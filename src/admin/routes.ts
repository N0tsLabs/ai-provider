import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ConfigManager } from '../config/config.js';
import type { CatalogManager } from '../catalog/modelsdev.js';
import type { GatewayService } from '../gateway.js';
import { BUILTIN, type RouterState, type ProviderRuntime } from '../providers/router.js';
import type { QuotaService, QuotaCard } from '../quota/quota.js';
import type { GatewayDatabase, StatsRow } from '../storage/database.js';
import { probeUpstreamModels, type ProbeInput } from '../providers/probe.js';
import { AdminAuth, AdminAuthError, ADMIN_PASSWORD_MIN_LENGTH, type AdminAuthState } from './auth.js';
import { ClientKeyStore, ClientKeyError, CLIENT_KEY_MIN_LENGTH, CLIENT_KEY_MAX_LENGTH } from './clientKeys.js';
import { testModelConnectivity } from './modelTest.js';

export interface AdminDeps {
  configManager: ConfigManager;
  catalog: CatalogManager;
  db: GatewayDatabase;
  quota: QuotaService;
  gateway: GatewayService;
  adminAuth: AdminAuth;
  clientKeys: ClientKeyStore;
  getRouter: () => RouterState;
  startedAt: number;
  version: string;
}

type Query = Record<string, unknown>;

function qStr(query: Query, key: string): string | undefined {
  const value = query[key];
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim() !== '') return value[0].trim();
  return undefined;
}

function qInt(query: Query, key: string, min: number, max: number): number | undefined | 'invalid' {
  const raw = qStr(query, key);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw)) return 'invalid';
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return 'invalid';
  return n;
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (/^\d{10,16}$/.test(value)) return Number(value);
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function protocolHintFromUrl(url: string): 'openai' | 'anthropic' {
  const pathOnly = url.split('?')[0] ?? url;
  if (pathOnly.includes('/messages') || pathOnly.startsWith('/anthropic/')) return 'anthropic';
  return 'openai';
}

function adminError(status: number, message: string, code: string, type = 'invalid_request_error'): Record<string, unknown> {
  return { error: { message, type, code, param: null } };
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const { configManager, catalog, db, quota, gateway, adminAuth, clientKeys, getRouter, startedAt, version } = deps;
  const authState = (): AdminAuthState => adminAuth.status();
  const authorized = async (request: FastifyRequest): Promise<boolean> => {
    const rawHeader = request.headers['x-admin-key'];
    const headerKey = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const authorization = request.headers.authorization;
    const bearer = typeof authorization === 'string' && /^Bearer\s+/i.test(authorization) ? authorization.replace(/^Bearer\s+/i, '').trim() : undefined;
    const candidate = headerKey || bearer;
    if (!candidate) return false;
    return adminAuth.verify(candidate);
  };
  const publicAuthPath = (request: FastifyRequest): boolean => {
    const pathname = request.url.split('?')[0];
    return (request.method === 'GET' && pathname === '/admin/api/auth/status')
      || (request.method === 'POST' && pathname === '/admin/api/auth/setup');
  };
  app.addHook('preHandler', async (request, reply) => {
    if (!request.url.startsWith('/admin/api/')) return;
    if (publicAuthPath(request)) return;
    if (await authorized(request)) return;
    reply.header('WWW-Authenticate', 'Bearer realm="ai-provider-admin"');
    const state = authState();
    if (!state.initialized) {
      reply.code(401).type('application/json').send(adminError(401, '首次使用需要先设置管理员密码。请打开管理面板完成初始化。', 'admin_setup_required', 'authentication_error'));
      return reply;
    }
    reply.code(401).type('application/json').send(adminError(401, '管理员密码无效，请重新输入。', 'invalid_admin_key', 'authentication_error'));
    return reply;
  });

  app.get('/admin/api/auth/status', async () => {
    const state = authState();
    return { ...state, minPasswordLength: ADMIN_PASSWORD_MIN_LENGTH, maxPasswordLength: 256 };
  });

  app.post('/admin/api/auth/setup', async (request, reply) => {
    const body = request.body as { password?: unknown } | undefined;
    if (!body || typeof body.password !== 'string') {
      reply.code(400).send(adminError(400, '请求体必须是 JSON，并且包含字符串字段 password。', 'invalid_admin_setup'));
      return;
    }
    try {
      await adminAuth.setup(body.password);
      return { ok: true, initialized: true, method: 'password' };
    } catch (error) {
      if (error instanceof AdminAuthError) {
        reply.code(error.statusCode).send(adminError(error.statusCode, error.message, error.code, error.statusCode === 409 ? 'conflict_error' : 'invalid_request_error'));
        return;
      }
      throw error;
    }
  });

  app.get('/admin/api/overview', async () => {
    const router = getRouter();
    const snapshot = catalog.getSnapshot();
    const providers = [...router.providers.values()];
    return {
      version,
      name: 'AI Provider Gateway',
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      time: new Date().toISOString(),
      config: {
        version: configManager.getVersion(),
        lastReloadAt: configManager.getLastReloadAt(),
        lastError: configManager.getLastError(),
        path: configManager.configPath,
        exposeQualifiedModels: configManager.getConfig().settings.exposeQualifiedModels,
      },
      catalog: catalog.status(),
      providers: {
        configured: providers.length,
        ready: providers.filter((p) => p.ready).length,
        unready: providers.filter((p) => !p.ready).length,
        modelsEnabled: router.models.filter((m) => !m.isAlias && !m.isProviderQualified).length,
        listedModels: router.models.length,
        aliases: Object.keys(router.aliases).length,
      },
      cooldowns: gateway.getCooldowns(),
      dataDir: configManager.getConfig().settings.dataDir,
      snapshotFetchedAt: snapshot.fetchedAt || null,
    };
  });

  app.get('/admin/api/logs', async (request, reply) => {
    const query = request.query as Query;
    const limit = qInt(query, 'limit', 1, 200);
    const offset = qInt(query, 'offset', 0, 1_000_000);
    const status = qInt(query, 'status', 100, 599);
    if (limit === 'invalid' || offset === 'invalid' || status === 'invalid') {
      reply.code(400).send(adminError(400, '筛选参数无效：limit 必须在 1 到 200 之间，offset 不能小于 0，status 必须是有效的 HTTP 状态码。', 'invalid_filter'));
      return;
    }
    const from = parseTime(qStr(query, 'from'));
    const to = parseTime(qStr(query, 'to'));
    if ((qStr(query, 'from') && from === undefined) || (qStr(query, 'to') && to === undefined)) {
      reply.code(400).send(adminError(400, '时间参数 from / to 必须是毫秒时间戳或 ISO 时间格式。', 'invalid_filter'));
      return;
    }
    const protocol = qStr(query, 'protocol');
    const outcome = qStr(query, 'outcome');
    return db.listLogs({
      ...(qStr(query, 'provider') ? { provider: qStr(query, 'provider')! } : {}),
      ...(qStr(query, 'model') ? { model: qStr(query, 'model')! } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(protocol ? { protocol } : {}),
      ...(outcome ? { outcome } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      limit: limit ?? 50,
      offset: offset ?? 0,
    });
  });

  app.get('/admin/api/logs/:id', async (request, reply) => {
    const id = Number((request.params as { id?: string }).id);
    if (!Number.isInteger(id) || id <= 0) {
      reply.code(400).send(adminError(400, '请求日志编号必须是正整数。', 'invalid_log_id'));
      return;
    }
    const log = db.getLog(id);
    if (!log) {
      reply.code(404).send(adminError(404, '未找到这条请求日志。', 'log_not_found', 'not_found_error'));
      return;
    }
    return log;
  });

  function statsInput(query: Query, reply: FastifyReply, mode: 'stats' | 'calendar'): { ok: true; value: Parameters<GatewayDatabase['stats']>[0] } | { ok: false } {
    const now = Date.now();
    const bucketRaw = qStr(query, 'bucket');
    const bucket = mode === 'calendar' ? 'day' : (bucketRaw === 'hour' || bucketRaw === 'day' ? bucketRaw : bucketRaw === undefined ? 'day' : null);
    if (!bucket) {
      reply.code(400).send(adminError(400, '聚合粒度 bucket 只能是 hour（小时）或 day（天）。', 'invalid_bucket'));
      return { ok: false };
    }
    const tzOffset = qInt(query, 'tz_offset', -840, 840);
    if (tzOffset === 'invalid') {
      reply.code(400).send(adminError(400, '时区偏移 tz_offset 必须是以分钟为单位的协调世界时偏移量，范围在 -840 到 840 之间。', 'invalid_timezone'));
      return { ok: false };
    }
    const from = parseTime(qStr(query, 'from'));
    const to = parseTime(qStr(query, 'to')) ?? now;
    if ((qStr(query, 'from') && from === undefined) || (qStr(query, 'to') && to === undefined)) {
      reply.code(400).send(adminError(400, '时间参数 from / to 必须是毫秒时间戳或 ISO 时间格式。', 'invalid_time'));
      return { ok: false };
    }
    const effectiveFrom = from ?? (bucket === 'hour' ? to - 24 * 3_600_000 : to - 364 * 86_400_000);
    if (effectiveFrom > to) {
      reply.code(400).send(adminError(400, '开始时间 from 不能晚于结束时间 to。', 'invalid_time_range'));
      return { ok: false };
    }
    const maxBuckets = bucket === 'hour' ? 24 * 62 : 3700;
    if ((to - effectiveFrom) / (bucket === 'hour' ? 3_600_000 : 86_400_000) > maxBuckets) {
      reply.code(400).send(adminError(400, `时间范围过大，无法按 ${bucket} 粒度聚合；请缩短范围或调整聚合粒度。`, 'range_too_large'));
      return { ok: false };
    }
    const status = qInt(query, 'status', 100, 599);
    if (status === 'invalid') {
      reply.code(400).send(adminError(400, 'status 必须是有效的 HTTP 状态码。', 'invalid_status'));
      return { ok: false };
    }
    return {
      ok: true,
      value: {
        bucket,
        tzOffset: tzOffset ?? -new Date().getTimezoneOffset(),
        from: effectiveFrom,
        to,
        ...(qStr(query, 'provider') ? { provider: qStr(query, 'provider')! } : {}),
        ...(qStr(query, 'model') ? { model: qStr(query, 'model')! } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(qStr(query, 'protocol') ? { protocol: qStr(query, 'protocol')! } : {}),
        ...(qStr(query, 'outcome') ? { outcome: qStr(query, 'outcome')! } : {}),
      },
    };
  }

  app.get('/admin/api/stats', async (request, reply) => {
    const parsed = statsInput(request.query as Query, reply, 'stats');
    if (!parsed.ok) return;
    const result = db.stats(parsed.value);
    return {
      ...result,
      byProvider: db.providerBreakdown(parsed.value),
      byModel: db.modelBreakdown(parsed.value),
      byProtocol: db.protocolBreakdown(parsed.value),
      byLatency: db.latencyBreakdown(parsed.value),
      byClient: db.clientBreakdown(parsed.value),
      bucket: parsed.value.bucket,
      from: new Date(parsed.value.from).toISOString(),
      to: new Date(parsed.value.to).toISOString(),
      fromMs: parsed.value.from,
      toMs: parsed.value.to,
      tzOffset: parsed.value.tzOffset,
    };
  });

  app.get('/admin/api/calendar', async (request, reply) => {
    const parsed = statsInput(request.query as Query, reply, 'calendar');
    if (!parsed.ok) return;
    const result = db.stats(parsed.value);
    const days = result.buckets;
    const max = {
      requests: Math.max(1, ...days.map((d) => d.requests)),
      tokens: Math.max(1, ...days.map((d) => d.totalTokens)),
      costUsd: Math.max(0.000001, ...days.map((d) => d.costUsd)),
    };
    return {
      days,
      max,
      summary: result.summary,
      from: new Date(parsed.value.from).toISOString(),
      to: new Date(parsed.value.to).toISOString(),
      tzOffset: parsed.value.tzOffset,
    };
  });

  app.get('/admin/api/providers', async () => {
    const router = getRouter();
    const health = db.providerHealth(Date.now() - 86_400_000);
    const cooldowns = gateway.getCooldowns();
    const providers = [...router.providers.values()].map((provider: ProviderRuntime) => {
      const h = health.get(provider.id);
      const attempts = h?.attempts ?? 0;
      const successes = h?.successes ?? 0;
      const rate = attempts > 0 ? successes / attempts : null;
      const cooldown = cooldowns[provider.id] ?? null;
      let status: string;
      if (!provider.ready) status = 'unconfigured';
      else if (cooldown) status = 'cooldown';
      else if (attempts === 0) status = 'idle';
      else if (rate !== null && rate >= 0.95) status = 'healthy';
      else if (rate !== null && rate >= 0.7) status = 'degraded';
      else status = 'unhealthy';
      return {
        id: provider.id,
        name: provider.name,
        custom: provider.custom,
        disabled: provider.disabled,
        ready: provider.ready,
        issues: provider.issues,
        credentialConfigured: provider.credentialConfigured,
        priority: provider.priority,
        weight: provider.weight,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        authStyle: provider.authStyle,
        modelsEnabled: provider.models.length,
        enabledModels: provider.models.map((m) => m.upstreamId),
        modelsAvailable: provider.allModels.length,
        availableModels: provider.allModels.map((m) => m.upstreamId),
        health: {
          status,
          window: '24h',
          attempts,
          successes,
          successRate: rate,
          avgLatencyMs: h?.avgLatencyMs ?? null,
          lastAttemptAt: h ? new Date(h.lastAttemptAt).toISOString() : null,
          recentErrors: db.recentProviderErrors(provider.id, 3),
          cooldown,
        },
      };
    });
    return { providers, generatedAt: new Date().toISOString() };
  });

  // Searchable model directory for the Access page. This is the admin view of
  // the same merged gateway model list exposed by /v1/models, enriched with
  // every source provider (ordered exactly as the router will try them) so
  // cross-provider name conflicts are transparent and debuggable.
  app.get('/admin/api/models', async () => {
    const router = getRouter();
    const models = router.models.map((info) => ({
      id: info.id,
      displayName: info.displayName,
      ownedBy: info.ownedBy,
      isAlias: info.isAlias === true,
      aliasTarget: info.aliasTarget ?? null,
      aliasTargets: info.aliasTargets ?? [],
      isProviderQualified: info.isProviderQualified === true,
      reasoning: info.reasoning === true,
      toolCall: info.toolCall === true,
      contextWindow: info.contextWindow ?? null,
      maxOutputTokens: info.maxOutputTokens ?? null,
      conflict: info.candidates.length > 1 && info.isAlias !== true && info.isProviderQualified !== true,
      sources: info.candidates
        .map((candidate) => {
          const provider = router.providers.get(candidate.providerId);
          return {
            providerId: candidate.providerId,
            providerName: provider?.name ?? candidate.providerId,
            modelId: candidate.modelId,
            priority: candidate.priority,
            weight: provider?.weight ?? 1,
            ready: provider?.ready === true,
          };
        })
        .sort((a, b) => b.priority - a.priority || a.providerId.localeCompare(b.providerId)),
    })).sort((a, b) => a.id.localeCompare(b.id));
    return {
      models,
      total: models.length,
      providerCount: new Set(models.flatMap((m) => m.sources.map((s) => s.providerId))).size,
      conflictCount: models.filter((m) => m.conflict).length,
      generatedAt: new Date().toISOString(),
    };
  });

  app.post('/admin/api/models/test', async (request, reply) => {
    const body = request.body as { model?: unknown } | undefined;
    const model = typeof body?.model === 'string' ? body.model.trim() : '';
    if (!model) {
      reply.code(400).send(adminError(400, '请求体必须包含模型名称 model。', 'invalid_model_test'));
      return;
    }
    const result = await testModelConnectivity(getRouter(), model);
    if (result.providerId === null && result.statusCode === 404) {
      reply.code(404).send({ ...result, error: { message: result.error, code: 'model_not_found', type: 'invalid_request_error' } });
      return;
    }
    return result;
  });

  // Provider-qualified model choices for building many-to-one alias groups.
  app.get('/admin/api/alias-candidates', async () => {
    const router = getRouter();
    const candidates: any[] = [];
    for (const provider of router.providers.values()) {
      if (!provider.ready) continue;
      for (const model of provider.models) {
        candidates.push({
          target: `${provider.id}/${model.upstreamId}`,
          providerId: provider.id,
          providerName: provider.name,
          modelId: model.upstreamId,
          displayName: model.catalog.name,
          reasoning: model.catalog.reasoning === true,
          toolCall: model.catalog.toolCall === true,
        });
      }
    }
    return { candidates: candidates.sort((a, b) => a.providerName.localeCompare(b.providerName) || a.modelId.localeCompare(b.modelId)) };
  });

  app.get('/admin/api/catalog', async () => {
    const snapshot = catalog.getSnapshot();
    return {
      status: catalog.status(),
      providers: Object.values(snapshot.providers)
        .map((p) => {
          const builtin = BUILTIN[p.id];
          const apiProtocol = p.defaultProtocol ?? builtin?.protocol ?? (p.apiHint ? 'openai' : null);
          const apiUrl = (apiProtocol ? p.defaultBaseUrls?.[apiProtocol] : undefined)
            || (apiProtocol ? p.apiHint : undefined)
            || builtin?.baseUrl
            || null;
          return {
            id: p.id,
            name: p.name,
            modelCount: Object.keys(p.models).length,
            apiHint: p.apiHint ?? null,
            defaultProtocol: p.defaultProtocol ?? null,
            defaultBaseUrls: p.defaultBaseUrls ?? {},
            // Effective endpoint/protocol used by the probe and router, including
            // gateway built-ins for catalog providers that omit `api`.
            apiProtocol,
            apiUrl,
            doc: p.doc ?? null,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  });

  app.get('/admin/api/catalog/providers/:id', async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const provider = catalog.getSnapshot().providers[id];
    if (!provider) {
      reply.code(404).send(adminError(404, '当前目录快照中未找到这个服务商。', 'provider_not_found', 'not_found_error'));
      return;
    }
    return {
      id: provider.id,
      name: provider.name,
      doc: provider.doc ?? null,
      defaultProtocol: provider.defaultProtocol ?? null,
      defaultBaseUrls: provider.defaultBaseUrls,
      apiHint: provider.apiHint ?? null,
      models: Object.values(provider.models).map((m) => ({
        id: m.id,
        name: m.name,
        type: m.type,
        reasoning: m.reasoning,
        toolCall: m.toolCall,
        contextWindow: m.contextWindow ?? null,
        maxOutputTokens: m.maxOutputTokens ?? null,
        pricing: m.pricing,
        deprecated: m.deprecated,
      })),
    };
  });

  app.post('/admin/api/catalog/refresh', async () => {
    const snapshot = await catalog.refresh(true);
    return { status: catalog.status(), refreshed: snapshot.stale === false };
  });

  app.get('/admin/api/quota', async (request, reply) => {
    const query = request.query as Query;
    const refresh = qStr(query, 'refresh') === 'true' || qStr(query, 'refresh') === '1';
    try {
      return await quota.getCards({ refresh });
    } catch (error) {
      reply.code(500).send(adminError(500, `额度汇总失败：${error instanceof Error ? error.message : String(error)}`, 'quota_failed', 'server_error'));
    }
  });

  // Validate an unsaved quota mapping against the provider's live credentials.
  // Only the authenticated administrator can call this; nothing is persisted.
  app.post('/admin/api/quota/preview', async (request, reply) => {
    const body = request.body as { providerId?: unknown; quota?: unknown } | undefined;
    if (!body || typeof body.providerId !== 'string' || (body.quota !== undefined && (typeof body.quota !== 'object' || body.quota === null || Array.isArray(body.quota)))) {
      reply.code(400).send({ ok: false, error: '请求体必须包含字符串 providerId，quota 为可选的 JSON 对象。' });
      return;
    }
    return await quota.preview(body.providerId, body.quota);
  });

  // Simple Add Provider flow: verify an upstream credential and read its live
  // /models list before saving anything. Only an authenticated admin can call.
  app.post('/admin/api/provider-probe', async (request, reply) => {
    const body = request.body as ProbeInput | undefined;
    if (!body || typeof body !== 'object') { reply.code(400).send({ ok: false, error: '连接探测请求内容必须是对象。' }); return; }
    try {
      const result = await probeUpstreamModels(body, getRouter(), catalog.getSnapshot());
      return { ok: true, models: result.models, count: result.models.length };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post('/admin/api/quota/refresh', async () => {
    return quota.getCards({ refresh: true });
  });

  app.get('/admin/api/config', async () => ({
    yaml: configManager.getRedactedYaml(),
    version: configManager.getVersion(),
    path: configManager.configPath,
    lastReloadAt: configManager.getLastReloadAt(),
    lastError: configManager.getLastError(),
    redacted: true,
    note: 'Literal secrets are shown as __GATEWAY_SECRET_PRESERVED__. Saving preserves them unless you replace them. Environment references such as ${OPENAI_API_KEY} stay visible and are expanded by the gateway at load time.',
  }));

  app.get('/admin/api/config-document', async () => ({
    document: configManager.getRedactedDocument(),
    version: configManager.getVersion(),
    lastReloadAt: configManager.getLastReloadAt(),
    lastError: configManager.getLastError(),
    redacted: true,
  }));

  app.put('/admin/api/config-document', { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const body = request.body as { document?: unknown; expectedVersion?: unknown } | undefined;
    if (!body || typeof body.document !== 'object' || body.document === null || Array.isArray(body.document)) {
      reply.code(400).send({ ok: false, error: '请求体必须是 JSON，并且包含 document 字段：{"document":{...},"expectedVersion":123}' });
      return;
    }
    const expected = typeof body.expectedVersion === 'number' && Number.isInteger(body.expectedVersion) ? body.expectedVersion : undefined;
    if (expected !== undefined && expected !== configManager.getVersion()) {
      reply.code(409).send({ ok: false, error: `配置已被其他修改更新（当前 v${configManager.getVersion()}，提交基于 v${expected}）。请重新加载后再保存。`, version: configManager.getVersion() });
      return;
    }
    const result = await configManager.saveDocument(body.document, expected);
    if (!result.ok) {
      reply.code(400).send({ ok: false, error: result.error, version: result.version });
      return;
    }
    return { ok: true, version: result.version, changed: result.changed, at: result.at };
  });

  // Browser-clipboard convenience for the gateway's own client keys. Only an
  // authenticated admin can call this; upstream provider credentials are never
  // included, and the admin key itself is never returned here.
  app.get('/admin/api/access-info', async () => ({
    clientKeys: clientKeys.effectiveKeys(configManager.getConfig().settings.clientKeys),
    note: 'These are gateway client keys, not upstream provider keys or the administrator password.',
  }));

  app.put('/admin/api/client-key', async (request, reply) => {
    const body = request.body as { key?: unknown } | undefined;
    if (!body || typeof body.key !== 'string') {
      reply.code(400).send(adminError(400, '请求体必须是 JSON，并且包含字符串字段 key。', 'invalid_client_key_update'));
      return;
    }
    try {
      const keys = await clientKeys.update(body.key, configManager.getConfig().settings.clientKeys);
      return { ok: true, clientKeys: keys, minLength: CLIENT_KEY_MIN_LENGTH, maxLength: CLIENT_KEY_MAX_LENGTH };
    } catch (error) {
      if (error instanceof ClientKeyError) {
        reply.code(error.statusCode).send(adminError(error.statusCode, error.message, error.code));
        return;
      }
      throw error;
    }
  });

  app.put('/admin/api/config', { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const body = request.body as { yaml?: unknown } | undefined;
    if (!body || typeof body.yaml !== 'string') {
      reply.code(400).send({ ok: false, error: '请求体必须是 JSON，并且包含 yaml 字段：{"yaml":"..."}' });
      return;
    }
    const result = await configManager.saveYaml(body.yaml);
    if (!result.ok) {
      reply.code(400).send({ ok: false, error: result.error, version: result.version });
      return;
    }
    return { ok: true, version: result.version, changed: result.changed, at: result.at };
  });

  app.post('/admin/api/config/reload', async () => {
    const result = await configManager.reloadFromDisk('admin-api');
    return result;
  });
}

export { protocolHintFromUrl, adminError };
