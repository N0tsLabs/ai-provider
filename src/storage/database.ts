import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Usage } from '../types.js';
import { extractClientIdentity } from '../providers/clientIdentity.js';

export interface AttemptInput {
  providerId: string;
  providerName: string;
  protocol: string;
  model: string;
  statusCode: number | null;
  ok: boolean;
  latencyMs: number;
  errorType?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface RequestLogInput {
  requestId: string;
  ts: number;
  completedAt: number;
  clientProtocol: string;
  surface: string;
  providerId: string | null;
  providerName: string | null;
  resolvedModel: string | null;
  upstreamProtocol: string | null;
  requestedModel: string;
  stream: boolean;
  statusCode: number;
  outcome: 'success' | 'error' | 'client_disconnected';
  errorType?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  latencyMs: number;
  ttftMs?: number | null;
  usage?: Usage | null;
  costUsd?: number | null;
  pricingStatus?: string;
  inputCostUsd?: number | null;
  outputCostUsd?: number | null;
  cacheReadCostUsd?: number | null;
  cacheWriteCostUsd?: number | null;
  attempts: AttemptInput[];
  aliasUsed?: string | null;
  clientName?: string | null;
  clientVersion?: string | null;
  userAgent?: string | null;
  clientIp?: string | null;
  clientMeta?: Record<string, string> | null;
}

export interface LogFilters {
  provider?: string;
  model?: string;
  status?: number;
  protocol?: string;
  outcome?: string;
  from?: number;
  to?: number;
}

export interface StatsQuery extends LogFilters {
  bucket: 'hour' | 'day';
  tzOffset: number;
  from: number;
  to: number;
}

export interface StatsRow {
  bucket: string;
  requests: number;
  successRequests: number;
  failedRequests: number;
  disconnectedRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  inputCostUsd: number;
  outputCostUsd: number;
  cacheReadCostUsd: number;
  cacheWriteCostUsd: number;
  pricedRequests: number;
  usageUnknownRequests: number;
  unpricedRequests: number;
  avgLatencyMs: number | null;
  avgTtftMs: number | null;
}

const REQUEST_COLUMNS = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  ts INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  client_protocol TEXT NOT NULL,
  surface TEXT NOT NULL,
  client_name TEXT,
  client_version TEXT,
  user_agent TEXT,
  client_ip TEXT,
  client_meta TEXT,
  provider_id TEXT,
  provider_name TEXT,
  resolved_model TEXT,
  upstream_protocol TEXT,
  requested_model TEXT NOT NULL,
  stream INTEGER NOT NULL DEFAULT 0,
  status_code INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  error_type TEXT,
  error_code TEXT,
  error_message TEXT,
  latency_ms INTEGER NOT NULL,
  ttft_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  reasoning_tokens INTEGER,
  total_tokens INTEGER,
  cost_usd REAL,
  pricing_status TEXT NOT NULL DEFAULT 'no_usage',
  input_cost_usd REAL,
  output_cost_usd REAL,
  cache_read_cost_usd REAL,
  cache_write_cost_usd REAL,
  attempts_count INTEGER NOT NULL DEFAULT 0,
  alias_used TEXT
`;

const ATTEMPT_COLUMNS = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  provider_id TEXT NOT NULL,
  provider_name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  model TEXT NOT NULL,
  status_code INTEGER,
  ok INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  error_type TEXT,
  error_code TEXT,
  error_message TEXT
`;

function roundCost(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  // Sub-cent precision is important for individual cheap-model requests.
  return Number(value.toFixed(10));
}

function asNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export class GatewayDatabase {
  readonly db: Database.Database;
  readonly file: string;

  constructor(file: string) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('busy_timeout = 5000');
    if (file !== ':memory:') this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  private migrate(): void {
    const version = Number(this.db.pragma('user_version', { simple: true }));
    if (version < 1) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS requests (${REQUEST_COLUMNS});
        CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts);
        CREATE INDEX IF NOT EXISTS idx_requests_provider_ts ON requests(provider_id, ts);
        CREATE INDEX IF NOT EXISTS idx_requests_model_ts ON requests(requested_model, ts);
        CREATE INDEX IF NOT EXISTS idx_requests_status_ts ON requests(status_code, ts);
        CREATE TABLE IF NOT EXISTS attempts (${ATTEMPT_COLUMNS});
        CREATE INDEX IF NOT EXISTS idx_attempts_provider_ts ON attempts(provider_id, ts);
        CREATE INDEX IF NOT EXISTS idx_attempts_request ON attempts(request_id);
        CREATE TABLE IF NOT EXISTS quota_cache (
          provider_id TEXT PRIMARY KEY,
          fetched_at INTEGER NOT NULL,
          payload TEXT NOT NULL
        );
        PRAGMA user_version = 1;
      `);
    }
    if (version < 2) {
      const columns = new Set((this.db.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>).map((c) => c.name));
      for (const [name, type] of [['client_name', 'TEXT'], ['client_version', 'TEXT'], ['user_agent', 'TEXT'], ['client_ip', 'TEXT'], ['client_meta', 'TEXT']] as const) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE requests ADD COLUMN ${name} ${type}`);
      }
      this.db.pragma('user_version = 2');
    }
  }

  close(): void {
    this.db.close();
  }

  recordRequest(input: RequestLogInput): number {
    const insertRequest = this.db.prepare(`
      INSERT INTO requests (
        request_id, ts, completed_at, client_protocol, surface, client_name, client_version, user_agent, client_ip, client_meta, provider_id, provider_name,
        resolved_model, upstream_protocol, requested_model, stream, status_code, outcome,
        error_type, error_code, error_message, latency_ms, ttft_ms,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
        cost_usd, pricing_status, input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_write_cost_usd,
        attempts_count, alias_used
      ) VALUES (
        @request_id, @ts, @completed_at, @client_protocol, @surface, @client_name, @client_version, @user_agent, @client_ip, @client_meta, @provider_id, @provider_name,
        @resolved_model, @upstream_protocol, @requested_model, @stream, @status_code, @outcome,
        @error_type, @error_code, @error_message, @latency_ms, @ttft_ms,
        @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens, @reasoning_tokens, @total_tokens,
        @cost_usd, @pricing_status, @input_cost_usd, @output_cost_usd, @cache_read_cost_usd, @cache_write_cost_usd,
        @attempts_count, @alias_used
      )
    `);
    const insertAttempt = this.db.prepare(`
      INSERT INTO attempts (
        request_id, ts, provider_id, provider_name, protocol, model, status_code, ok, latency_ms,
        error_type, error_code, error_message
      ) VALUES (
        @request_id, @ts, @provider_id, @provider_name, @protocol, @model, @status_code, @ok, @latency_ms,
        @error_type, @error_code, @error_message
      )
    `);
    const tx = this.db.transaction((log: RequestLogInput): number => {
      const usage = log.usage ?? null;
      const info = insertRequest.run({
        request_id: log.requestId,
        ts: Math.round(log.ts),
        completed_at: Math.round(log.completedAt),
        client_protocol: log.clientProtocol,
        surface: log.surface,
        client_name: log.clientName ?? null,
        client_version: log.clientVersion ?? null,
        user_agent: log.userAgent ?? null,
        client_ip: log.clientIp ?? null,
        client_meta: log.clientMeta ? JSON.stringify(log.clientMeta) : null,
        provider_id: log.providerId,
        provider_name: log.providerName,
        resolved_model: log.resolvedModel,
        upstream_protocol: log.upstreamProtocol,
        requested_model: log.requestedModel,
        stream: log.stream ? 1 : 0,
        status_code: log.statusCode,
        outcome: log.outcome,
        error_type: log.errorType ?? null,
        error_code: log.errorCode ?? null,
        error_message: log.errorMessage ?? null,
        latency_ms: Math.max(0, Math.round(log.latencyMs)),
        ttft_ms: log.ttftMs === null || log.ttftMs === undefined ? null : Math.max(0, Math.round(log.ttftMs)),
        input_tokens: usage?.inputTokens ?? null,
        output_tokens: usage?.outputTokens ?? null,
        cache_read_tokens: usage?.cacheReadTokens ?? null,
        cache_write_tokens: usage?.cacheWriteTokens ?? null,
        reasoning_tokens: usage?.reasoningTokens ?? null,
        total_tokens: usage?.totalTokens ?? null,
        cost_usd: roundCost(log.costUsd),
        pricing_status: log.pricingStatus ?? 'no_usage',
        input_cost_usd: roundCost(log.inputCostUsd),
        output_cost_usd: roundCost(log.outputCostUsd),
        cache_read_cost_usd: roundCost(log.cacheReadCostUsd),
        cache_write_cost_usd: roundCost(log.cacheWriteCostUsd),
        attempts_count: log.attempts.length,
        alias_used: log.aliasUsed ?? null,
      });
      for (const attempt of log.attempts) {
        insertAttempt.run({
          request_id: log.requestId,
          ts: Math.round(log.completedAt),
          provider_id: attempt.providerId,
          provider_name: attempt.providerName,
          protocol: attempt.protocol,
          model: attempt.model,
          status_code: attempt.statusCode,
          ok: attempt.ok ? 1 : 0,
          latency_ms: Math.max(0, Math.round(attempt.latencyMs)),
          error_type: attempt.errorType ?? null,
          error_code: attempt.errorCode ?? null,
          error_message: attempt.errorMessage ?? null,
        });
      }
      return Number(info.lastInsertRowid);
    });
    return tx(input);
  }

  private whereFor(filters: LogFilters): { clause: string; params: Record<string, unknown> } {
    const parts: string[] = [];
    const params: Record<string, unknown> = {};
    if (filters.provider) {
      parts.push('provider_id = @provider');
      params.provider = filters.provider;
    }
    if (filters.model) {
      parts.push("(requested_model LIKE @model ESCAPE '\\' OR resolved_model LIKE @model ESCAPE '\\')");
      params.model = `%${escapeLike(filters.model)}%`;
    }
    if (filters.status !== undefined) {
      parts.push('status_code = @status');
      params.status = filters.status;
    }
    if (filters.protocol) {
      parts.push('client_protocol = @protocol');
      params.protocol = filters.protocol;
    }
    if (filters.outcome) {
      parts.push('outcome = @outcome');
      params.outcome = filters.outcome;
    }
    if (filters.from !== undefined) {
      parts.push('ts >= @from');
      params.from = filters.from;
    }
    if (filters.to !== undefined) {
      parts.push('ts <= @to');
      params.to = filters.to;
    }
    return { clause: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '', params };
  }

  listLogs(filters: LogFilters & { limit: number; offset: number }): { total: number; items: Record<string, unknown>[] } {
    const { clause, params } = this.whereFor(filters);
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM requests ${clause}`).get(params) as { c: number }).c);
    const rows = this.db.prepare(`SELECT * FROM requests ${clause} ORDER BY ts DESC, id DESC LIMIT @limit OFFSET @offset`)
      .all({ ...params, limit: filters.limit, offset: filters.offset }) as Array<Record<string, unknown>>;
    const list = rows.map((row) => {
      const attemptRows = this.db.prepare('SELECT * FROM attempts WHERE request_id = ? ORDER BY id').all(String(row.request_id)) as Array<Record<string, unknown>>;
      return this.mapLog(row, attemptRows);
    });
    return { total, items: list };
  }

  getLog(id: number): Record<string, unknown> | null {
    const row = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const attemptRows = this.db.prepare('SELECT * FROM attempts WHERE request_id = ? ORDER BY id').all(String(row.request_id)) as Array<Record<string, unknown>>;
    return this.mapLog(row, attemptRows);
  }

  /**
   * Older logs may have stored a generic SDK or "unknown" label even though the
   * User-Agent carried the real application name. Re-run the current identity
   * rules for those rows once at startup; explicitly identified rows are never
   * overwritten.
   */
  reclassifyLegacyClientIdentities(): number {
    const rows = this.db.prepare(`
      SELECT id, client_name, client_version, user_agent, client_meta
      FROM requests
      WHERE user_agent IS NOT NULL AND user_agent <> '' AND (
        client_name IS NULL OR client_name = '' OR client_name = '未知客户端'
        OR client_name LIKE 'Stainless SDK%'
        OR client_name LIKE 'OpenAI SDK%'
        OR client_name LIKE 'Anthropic SDK%'
      )
    `).all() as Array<{ id: number; client_name: string | null; client_version: string | null; user_agent: string; client_meta: string | null }>;
    if (rows.length === 0) return 0;
    const update = this.db.prepare('UPDATE requests SET client_name = ?, client_version = ? WHERE id = ?');
    const run = this.db.transaction(() => {
      let changed = 0;
      for (const row of rows) {
        let meta: Record<string, string> = {};
        if (row.client_meta) {
          try {
            const parsed: unknown = JSON.parse(row.client_meta);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, string>;
          } catch {
            meta = {};
          }
        }
        const identity = extractClientIdentity({ 'user-agent': row.user_agent, ...meta }, null);
        if (!identity.name || identity.name === '未知客户端') continue;
        if (identity.name === row.client_name && identity.version === row.client_version) continue;
        update.run(identity.name, identity.version, row.id);
        changed++;
      }
      return changed;
    });
    return run();
  }

  private mapLog(row: Record<string, unknown>, attemptRows: Array<Record<string, unknown>>): Record<string, unknown> {
    return {
      id: row.id,
      requestId: row.request_id,
      ts: row.ts,
      timestamp: new Date(asNumber(row.ts)).toISOString(),
      completedAt: row.completed_at,
      clientProtocol: row.client_protocol,
      surface: row.surface,
      clientName: row.client_name ?? null,
      clientVersion: row.client_version ?? null,
      userAgent: row.user_agent ?? null,
      clientIp: row.client_ip ?? null,
      clientMeta: typeof row.client_meta === 'string' ? (() => { try { const parsed = JSON.parse(row.client_meta); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null; } catch { return null; } })() : null,
      providerId: row.provider_id,
      providerName: row.provider_name,
      resolvedModel: row.resolved_model,
      upstreamProtocol: row.upstream_protocol,
      requestedModel: row.requested_model,
      stream: row.stream === 1,
      statusCode: row.status_code,
      outcome: row.outcome,
      errorType: row.error_type,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      latencyMs: row.latency_ms,
      ttftMs: row.ttft_ms,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      reasoningTokens: row.reasoning_tokens,
      totalTokens: row.total_tokens,
      costUsd: row.cost_usd,
      pricingStatus: row.pricing_status,
      inputCostUsd: row.input_cost_usd,
      outputCostUsd: row.output_cost_usd,
      cacheReadCostUsd: row.cache_read_cost_usd,
      cacheWriteCostUsd: row.cache_write_cost_usd,
      attemptsCount: row.attempts_count,
      aliasUsed: row.alias_used,
      attempts: attemptRows.map((a) => ({
        providerId: a.provider_id,
        providerName: a.provider_name,
        protocol: a.protocol,
        model: a.model,
        statusCode: a.status_code,
        ok: a.ok === 1,
        latencyMs: a.latency_ms,
        errorType: a.error_type,
        errorCode: a.error_code,
        errorMessage: a.error_message,
      })),
    };
  }

  stats(query: StatsQuery): { summary: StatsRow; buckets: StatsRow[] } {
    const { clause, params } = this.whereFor(query);
    const offsetModifier = `${query.tzOffset >= 0 ? '+' : ''}${Math.trunc(query.tzOffset)} minutes`;
    const format = query.bucket === 'hour' ? '%Y-%m-%dT%H:00' : '%Y-%m-%d';
    const select = `
      strftime('${format}', ts / 1000, 'unixepoch', @tzmod) AS bucket,
      COUNT(*) AS requests,
      SUM(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END) AS successRequests,
      SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS failedRequests,
      SUM(CASE WHEN outcome = 'client_disconnected' THEN 1 ELSE 0 END) AS disconnectedRequests,
      SUM(COALESCE(input_tokens, 0)) AS inputTokens,
      SUM(COALESCE(output_tokens, 0)) AS outputTokens,
      SUM(COALESCE(cache_read_tokens, 0)) AS cacheReadTokens,
      SUM(COALESCE(cache_write_tokens, 0)) AS cacheWriteTokens,
      SUM(COALESCE(reasoning_tokens, 0)) AS reasoningTokens,
      SUM(COALESCE(total_tokens, 0)) AS totalTokens,
      SUM(COALESCE(cost_usd, 0)) AS costUsd,
      SUM(COALESCE(input_cost_usd, 0)) AS inputCostUsd,
      SUM(COALESCE(output_cost_usd, 0)) AS outputCostUsd,
      SUM(COALESCE(cache_read_cost_usd, 0)) AS cacheReadCostUsd,
      SUM(COALESCE(cache_write_cost_usd, 0)) AS cacheWriteCostUsd,
      SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS pricedRequests,
      SUM(CASE WHEN pricing_status = 'no_usage' THEN 1 ELSE 0 END) AS usageUnknownRequests,
      SUM(CASE WHEN pricing_status = 'unpriced' THEN 1 ELSE 0 END) AS unpricedRequests,
      AVG(latency_ms) AS avgLatencyMs,
      AVG(ttft_ms) AS avgTtftMs
    `;
    const rows = this.db.prepare(`SELECT ${select} FROM requests ${clause} GROUP BY bucket ORDER BY bucket`).all({ ...params, tzmod: offsetModifier }) as Array<Record<string, unknown>>;
    const byBucket = new Map<string, StatsRow>();
    for (const r of rows) byBucket.set(String(r.bucket ?? ''), this.mapStats(r));
    const buckets: StatsRow[] = [];
    const startLocal = query.from + query.tzOffset * 60_000;
    const endLocal = query.to + query.tzOffset * 60_000;
    const step = query.bucket === 'hour' ? 3_600_000 : 86_400_000;
    let cursor = query.bucket === 'hour'
      ? Math.floor(startLocal / step) * step
      : Math.floor(startLocal / step) * step;
    if (query.bucket === 'day') {
      // Date buckets are aligned to local calendar days in the shifted epoch.
      cursor = Math.floor(startLocal / step) * step;
    }
    let guard = 0;
    while (cursor <= endLocal && guard < 100_000) {
      const iso = new Date(cursor).toISOString();
      const key = query.bucket === 'hour' ? `${iso.slice(0, 13)}:00` : iso.slice(0, 10);
      buckets.push(byBucket.get(key) ?? this.emptyStatsRow(key));
      cursor += step;
      guard++;
    }
    // The all-time/range summary is computed independently of bucketing.
    const summaryRow = this.db.prepare(`SELECT ${select.replace(/strftime\([^)]*\) AS bucket,/, "'total' AS bucket,")} FROM requests ${clause}`)
      .get({ ...params, tzmod: offsetModifier }) as Record<string, unknown>;
    const summary = this.mapStats(summaryRow);
    summary.bucket = `${new Date(query.from).toISOString()}..${new Date(query.to).toISOString()}`;
    return { summary, buckets };
  }

  private mapStats(r: Record<string, unknown>): StatsRow {
    return {
      bucket: String(r.bucket ?? ''),
      requests: asNumber(r.requests),
      successRequests: asNumber(r.successRequests),
      failedRequests: asNumber(r.failedRequests),
      disconnectedRequests: asNumber(r.disconnectedRequests),
      inputTokens: asNumber(r.inputTokens),
      outputTokens: asNumber(r.outputTokens),
      cacheReadTokens: asNumber(r.cacheReadTokens),
      cacheWriteTokens: asNumber(r.cacheWriteTokens),
      reasoningTokens: asNumber(r.reasoningTokens),
      totalTokens: asNumber(r.totalTokens),
      costUsd: Number(asNumber(r.costUsd).toFixed(10)),
      inputCostUsd: Number(asNumber(r.inputCostUsd).toFixed(10)),
      outputCostUsd: Number(asNumber(r.outputCostUsd).toFixed(10)),
      cacheReadCostUsd: Number(asNumber(r.cacheReadCostUsd).toFixed(10)),
      cacheWriteCostUsd: Number(asNumber(r.cacheWriteCostUsd).toFixed(10)),
      pricedRequests: asNumber(r.pricedRequests),
      usageUnknownRequests: asNumber(r.usageUnknownRequests),
      unpricedRequests: asNumber(r.unpricedRequests),
      avgLatencyMs: asNullableNumber(r.avgLatencyMs),
      avgTtftMs: asNullableNumber(r.avgTtftMs),
    };
  }

  private emptyStatsRow(bucket: string): StatsRow {
    return {
      bucket,
      requests: 0, successRequests: 0, failedRequests: 0, disconnectedRequests: 0,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0,
      costUsd: 0, inputCostUsd: 0, outputCostUsd: 0, cacheReadCostUsd: 0, cacheWriteCostUsd: 0, pricedRequests: 0, usageUnknownRequests: 0, unpricedRequests: 0, avgLatencyMs: null, avgTtftMs: null,
    };
  }

  /** Per-provider totals for the same filter window, used by the analytics page. */
  providerBreakdown(query: LogFilters): Array<{
    providerId: string | null;
    providerName: string;
    requests: number;
    successes: number;
    failed: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd: number;
    unpricedRequests: number;
    avgLatencyMs: number | null;
  }> {
    const { clause, params } = this.whereFor(query);
    const rows = this.db.prepare(`
      SELECT provider_id, provider_name, COUNT(*) AS requests,
        SUM(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END) AS successes,
        SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS failed,
        SUM(COALESCE(input_tokens, 0)) AS inputTokens,
        SUM(COALESCE(output_tokens, 0)) AS outputTokens,
        SUM(COALESCE(total_tokens, 0)) AS totalTokens,
        SUM(COALESCE(cost_usd, 0)) AS costUsd,
        SUM(CASE WHEN pricing_status IN ('unpriced', 'no_usage') THEN 1 ELSE 0 END) AS unpricedRequests,
        AVG(latency_ms) AS avgLatencyMs
      FROM requests ${clause}
      GROUP BY provider_id, provider_name
      ORDER BY requests DESC, provider_id ASC
    `).all(params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      providerId: r.provider_id === null ? null : String(r.provider_id),
      providerName: r.provider_name === null ? '未路由 / 网关拒绝' : String(r.provider_name),
      requests: asNumber(r.requests),
      successes: asNumber(r.successes),
      failed: asNumber(r.failed),
      inputTokens: asNumber(r.inputTokens),
      outputTokens: asNumber(r.outputTokens),
      totalTokens: asNumber(r.totalTokens),
      costUsd: Number(asNumber(r.costUsd).toFixed(10)),
      unpricedRequests: asNumber(r.unpricedRequests),
      avgLatencyMs: asNullableNumber(r.avgLatencyMs),
    }));
  }

  /** Model usage ranking for charts (final upstream model, falling back to requested model). */
  modelBreakdown(query: LogFilters): Array<{
    model: string;
    requests: number;
    successes: number;
    failed: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd: number;
    avgLatencyMs: number | null;
  }> {
    const { clause, params } = this.whereFor(query);
    const rows = this.db.prepare(`
      SELECT COALESCE(resolved_model, requested_model, '未知模型') AS model,
        COUNT(*) AS requests,
        SUM(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END) AS successes,
        SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS failed,
        SUM(COALESCE(input_tokens, 0)) AS inputTokens,
        SUM(COALESCE(output_tokens, 0)) AS outputTokens,
        SUM(COALESCE(total_tokens, 0)) AS totalTokens,
        SUM(COALESCE(cost_usd, 0)) AS costUsd,
        AVG(latency_ms) AS avgLatencyMs
      FROM requests ${clause}
      GROUP BY model
      ORDER BY totalTokens DESC, requests DESC
      LIMIT 20
    `).all(params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      model: String(r.model ?? '未知模型'),
      requests: asNumber(r.requests),
      successes: asNumber(r.successes),
      failed: asNumber(r.failed),
      inputTokens: asNumber(r.inputTokens),
      outputTokens: asNumber(r.outputTokens),
      totalTokens: asNumber(r.totalTokens),
      costUsd: Number(asNumber(r.costUsd).toFixed(10)),
      avgLatencyMs: asNullableNumber(r.avgLatencyMs),
    }));
  }

  /** Request distribution grouped by incoming client protocol. */
  protocolBreakdown(query: LogFilters): Array<{ protocol: string; requests: number; successes: number; totalTokens: number; costUsd: number }> {
    const { clause, params } = this.whereFor(query);
    const rows = this.db.prepare(`
      SELECT client_protocol AS protocol, COUNT(*) AS requests,
        SUM(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END) AS successes,
        SUM(COALESCE(total_tokens, 0)) AS totalTokens,
        SUM(COALESCE(cost_usd, 0)) AS costUsd
      FROM requests ${clause}
      GROUP BY client_protocol
      ORDER BY requests DESC
    `).all(params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ protocol: String(r.protocol ?? ''), requests: asNumber(r.requests), successes: asNumber(r.successes), totalTokens: asNumber(r.totalTokens), costUsd: Number(asNumber(r.costUsd).toFixed(10)) }));
  }

  /** Coarse total-request latency histogram; labels stay language-neutral here. */
  latencyBreakdown(query: LogFilters): Array<{ id: string; requests: number }> {
    const { clause, params } = this.whereFor(query);
    const row = this.db.prepare(`
      SELECT
        SUM(CASE WHEN latency_ms < 500 THEN 1 ELSE 0 END) AS lt500,
        SUM(CASE WHEN latency_ms >= 500 AND latency_ms < 1000 THEN 1 ELSE 0 END) AS ms500_1000,
        SUM(CASE WHEN latency_ms >= 1000 AND latency_ms < 3000 THEN 1 ELSE 0 END) AS ms1000_3000,
        SUM(CASE WHEN latency_ms >= 3000 AND latency_ms < 10000 THEN 1 ELSE 0 END) AS ms3000_10000,
        SUM(CASE WHEN latency_ms >= 10000 THEN 1 ELSE 0 END) AS gte10000
      FROM requests ${clause}
    `).get(params) as Record<string, unknown>;
    return [
      { id: 'lt500', requests: asNumber(row.lt500) },
      { id: 'ms500_1000', requests: asNumber(row.ms500_1000) },
      { id: 'ms1000_3000', requests: asNumber(row.ms1000_3000) },
      { id: 'ms3000_10000', requests: asNumber(row.ms3000_10000) },
      { id: 'gte10000', requests: asNumber(row.gte10000) },
    ];
  }

  /** Requests grouped by the client application identified from request headers. */
  clientBreakdown(query: LogFilters): Array<{ client: string; requests: number; successes: number; failed: number; totalTokens: number; costUsd: number }> {
    const { clause, params } = this.whereFor(query);
    const rows = this.db.prepare(`
      SELECT COALESCE(NULLIF(client_name, ''), '未知客户端（旧日志）') AS client,
        COUNT(*) AS requests,
        SUM(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END) AS successes,
        SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS failed,
        SUM(COALESCE(total_tokens, 0)) AS totalTokens,
        SUM(COALESCE(cost_usd, 0)) AS costUsd
      FROM requests ${clause}
      GROUP BY client
      ORDER BY requests DESC, client ASC
      LIMIT 20
    `).all(params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      client: String(r.client ?? '未知客户端（旧日志）'),
      requests: asNumber(r.requests),
      successes: asNumber(r.successes),
      failed: asNumber(r.failed),
      totalTokens: asNumber(r.totalTokens),
      costUsd: Number(asNumber(r.costUsd).toFixed(10)),
    }));
  }

  providerHealth(sinceMs: number): Map<string, ProviderHealthRow> {
    const rows = this.db.prepare(`
      SELECT provider_id,
        COUNT(*) AS attempts,
        SUM(ok) AS successes,
        AVG(latency_ms) AS avg_latency_ms,
        MAX(ts) AS last_attempt_at
      FROM attempts WHERE ts >= ? GROUP BY provider_id
    `).all(sinceMs) as Array<Record<string, unknown>>;
    const map = new Map<string, ProviderHealthRow>();
    for (const row of rows) {
      map.set(String(row.provider_id), {
        attempts: asNumber(row.attempts),
        successes: asNumber(row.successes),
        avgLatencyMs: asNullableNumber(row.avg_latency_ms),
        lastAttemptAt: asNumber(row.last_attempt_at),
        recentErrors: [],
      });
    }
    return map;
  }

  recentProviderErrors(providerId: string, limit = 3): Array<Record<string, unknown>> {
    const rows = this.db.prepare(`
      SELECT id, request_id, ts, status_code, protocol, model, latency_ms, error_type, error_code, error_message
      FROM attempts WHERE provider_id = ? AND ok = 0 ORDER BY ts DESC, id DESC LIMIT ?
    `).all(providerId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ts: r.ts,
      timestamp: new Date(asNumber(r.ts)).toISOString(),
      requestId: r.request_id,
      statusCode: r.status_code,
      protocol: r.protocol,
      model: r.model,
      latencyMs: r.latency_ms,
      errorType: r.error_type,
      errorCode: r.error_code,
      errorMessage: r.error_message,
    }));
  }

  /** Per-provider local gateway usage totals since a timestamp. */
  localUsageByProvider(sinceMs: number): Map<string, { requests: number; tokens: number; costUsd: number; pricedRequests: number }> {
    const rows = this.db.prepare(`
      SELECT provider_id, COUNT(*) AS requests, SUM(COALESCE(total_tokens, 0)) AS tokens,
        SUM(COALESCE(cost_usd, 0)) AS costUsd, SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS pricedRequests
      FROM requests WHERE ts >= ? AND provider_id IS NOT NULL GROUP BY provider_id
    `).all(sinceMs) as Array<Record<string, unknown>>;
    const map = new Map<string, { requests: number; tokens: number; costUsd: number; pricedRequests: number }>();
    for (const row of rows) {
      map.set(String(row.provider_id), {
        requests: asNumber(row.requests),
        tokens: asNumber(row.tokens),
        costUsd: asNumber(row.costUsd),
        pricedRequests: asNumber(row.pricedRequests),
      });
    }
    return map;
  }

  getQuotaCache(providerId: string): { fetchedAt: number; payload: Record<string, unknown> } | null {
    const row = this.db.prepare('SELECT fetched_at, payload FROM quota_cache WHERE provider_id = ?').get(providerId) as { fetched_at: number; payload: string } | undefined;
    if (!row) return null;
    try {
      const parsed: unknown = JSON.parse(row.payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { fetchedAt: row.fetched_at, payload: parsed as Record<string, unknown> };
    } catch {
      // A corrupt cache row should behave like a cache miss.
    }
    return null;
  }

  setQuotaCache(providerId: string, fetchedAt: number, payload: Record<string, unknown>): void {
    this.db.prepare(`
      INSERT INTO quota_cache (provider_id, fetched_at, payload) VALUES (?, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET fetched_at = excluded.fetched_at, payload = excluded.payload
    `).run(providerId, fetchedAt, JSON.stringify(payload));
  }
}

export interface ProviderHealthRow {
  attempts: number;
  successes: number;
  avgLatencyMs: number | null;
  lastAttemptAt: number;
  recentErrors: Array<Record<string, unknown>>;
}
