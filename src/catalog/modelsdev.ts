import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CatalogApi,
  CatalogModel,
  CatalogOptions,
  CatalogProvider,
  CatalogSnapshot,
  CatalogStatus,
  UpstreamProtocol,
} from '../types.js';
import { normalizeCost } from './pricing.js';

const V1_DEFAULT = 'https://models.dev/api.json';
const V2_DEFAULT = 'https://models.dev/experimental/v2.0/api.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function normalizeProtocolName(value: string): UpstreamProtocol | undefined {
  switch (value) {
    case 'openai':
    case 'chat-completions':
    case 'openai-chat':
      return 'openai';
    case 'anthropic':
    case 'messages':
      return 'anthropic';
    case 'openai-responses':
    case 'responses':
      return 'openai-responses';
    default:
      return undefined;
  }
}

function normalizeApis(rawApis: unknown): Partial<Record<UpstreamProtocol, CatalogApi>> {
  const result: Partial<Record<UpstreamProtocol, CatalogApi>> = {};
  if (!isRecord(rawApis)) return result;
  for (const [name, value] of Object.entries(rawApis)) {
    const proto = normalizeProtocolName(name);
    if (!proto) continue;
    const apiObj = isRecord(value) ? value : {};
    const baseUrl = str(apiObj.base_url);
    result[proto] = {
      ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, '') } : {}),
      ...(name === 'recommended' ? { recommended: true } : {}),
    };
  }
  return result;
}

function normalizeModelV2(id: string, raw: unknown): CatalogModel {
  const m = isRecord(raw) ? raw : {};
  const caps = isRecord(m.capabilities) ? m.capabilities : {};
  const tools = isRecord(caps.tools) ? caps.tools : {};
  const reasoning = isRecord(caps.reasoning) ? caps.reasoning : {};
  const modalities = isRecord(m.modalities) ? m.modalities : {};
  const inputs = Array.isArray(modalities.input) ? modalities.input : [];
  const limit = isRecord(m.limit) ? m.limit : {};
  return {
    id,
    name: str(m.name) ?? id,
    ...(str(m.description) ? { description: str(m.description) } : {}),
    ...(str(m.family) ? { family: str(m.family) } : {}),
    type: str(m.type) ?? 'chat',
    reasoning: reasoning.supported === true,
    toolCall: tools.supported === true,
    attachment: inputs.some((entry) => typeof entry === 'string' && entry !== 'text'),
    ...(num(limit.context) !== undefined ? { contextWindow: num(limit.context) } : {}),
    ...(num(limit.output) !== undefined ? { maxOutputTokens: num(limit.output) } : {}),
    pricing: normalizeCost(m.cost),
    ...(str(m.release_date) ? { releaseDate: str(m.release_date) } : {}),
    deprecated: str(m.status) === 'deprecated',
    ...(str(m.canonical_id) ? { canonicalId: str(m.canonical_id) } : {}),
    apis: normalizeApis(m.api),
    source: 'models.dev',
  };
}

function normalizeModelV1(id: string, raw: unknown): CatalogModel {
  const m = isRecord(raw) ? raw : {};
  const modalities = isRecord(m.modalities) ? m.modalities : {};
  const inputs = Array.isArray(modalities.input) ? modalities.input : [];
  const limit = isRecord(m.limit) ? m.limit : {};
  return {
    id,
    name: str(m.name) ?? id,
    ...(str(m.description) ? { description: str(m.description) } : {}),
    ...(str(m.family) ? { family: str(m.family) } : {}),
    type: str(m.type) ?? 'chat',
    reasoning: m.reasoning === true,
    toolCall: m.tool_call === true,
    attachment: m.attachment === true || inputs.some((entry) => typeof entry === 'string' && entry !== 'text'),
    ...(num(limit.context) !== undefined ? { contextWindow: num(limit.context) } : {}),
    ...(num(limit.output) !== undefined ? { maxOutputTokens: num(limit.output) } : {}),
    pricing: normalizeCost(m.cost),
    ...(str(m.release_date) ? { releaseDate: str(m.release_date) } : {}),
    deprecated: str(m.status) === 'deprecated',
    ...(str(m.canonical_model_id) ? { canonicalId: str(m.canonical_model_id) } : {}),
    apis: {},
    source: 'models.dev',
  };
}

function inferDefaultProtocol(id: string, npm: string | undefined, modelApis: Array<Partial<Record<UpstreamProtocol, CatalogApi>>>, apiHint?: string): UpstreamProtocol | undefined {
  if (id === 'anthropic' || id.startsWith('anthropic-')) return 'anthropic';
  if (id === 'openai') return 'openai';
  if (id === 'openai-codex' || id === 'openai-chatgpt') return 'openai-responses';
  const counts: Record<UpstreamProtocol, number> = { openai: 0, anthropic: 0, 'openai-responses': 0 };
  for (const apis of modelApis) {
    for (const key of Object.keys(apis) as UpstreamProtocol[]) counts[key] += 1;
  }
  if (counts.openai > 0) return 'openai';
  if (counts['openai-responses'] > 0) return 'openai-responses';
  if (counts.anthropic > 0) return 'anthropic';
  if (npm === '@ai-sdk/anthropic') return 'anthropic';
  // models.dev's optional `api` field is an OpenAI-compatible endpoint hint.
  // Most community providers in v1 expose only `api` + an AI SDK npm hint;
  // treating those as unknown made them disappear from the provider picker and
  // left providers without an explicit protocol override unroutable.
  if (npm === '@ai-sdk/openai-compatible' || npm === '@ai-sdk/openai') return 'openai';
  if (apiHint) return 'openai';
  return undefined;
}

function collectProviderDefaults(provider: CatalogProvider): void {
  const counts: Partial<Record<UpstreamProtocol, Map<string, number>>> = {};
  for (const model of Object.values(provider.models)) {
    for (const proto of Object.keys(model.apis) as UpstreamProtocol[]) {
      const baseUrl = model.apis[proto]?.baseUrl;
      if (!baseUrl) continue;
      const counter = counts[proto] ?? (counts[proto] = new Map());
      counter.set(baseUrl, (counter.get(baseUrl) ?? 0) + 1);
    }
  }
  for (const [protoRaw, counter] of Object.entries(counts)) {
    const proto = protoRaw as UpstreamProtocol;
    const best = [...counter.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best) provider.defaultBaseUrls[proto] = best[0];
  }
}

export function normalizeModelsDev(raw: unknown, version: 'v1' | 'v2'): Record<string, CatalogProvider> {
  if (!isRecord(raw)) throw new Error('models.dev response is not a JSON object');
  const providers: Record<string, CatalogProvider> = {};
  for (const [key, rawProvider] of Object.entries(raw)) {
    if (!isRecord(rawProvider)) continue;
    const rawModels = isRecord(rawProvider.models) ? rawProvider.models : {};
    const id = str(rawProvider.id) ?? key;
    const models: Record<string, CatalogModel> = {};
    for (const [modelKey, rawModel] of Object.entries(rawModels)) {
      const modelId = version === 'v2' ? (str(isRecord(rawModel) ? rawModel.id : undefined) ?? modelKey) : modelKey;
      models[modelId] = version === 'v2' ? normalizeModelV2(modelId, rawModel) : normalizeModelV1(modelId, rawModel);
    }
    const env = Array.isArray(rawProvider.env) ? rawProvider.env.filter((e): e is string => typeof e === 'string') : [];
    const npm = str(rawProvider.npm);
    const apiHint = str(rawProvider.api)?.replace(/\/+$/, '');
    const provider: CatalogProvider = {
      id,
      name: str(rawProvider.name) ?? id,
      ...(str(rawProvider.doc) ? { doc: str(rawProvider.doc) } : {}),
      env,
      ...(apiHint ? { apiHint } : {}),
      ...(npm ? { npm } : {}),
      defaultBaseUrls: {},
      models,
      sourceVersion: version,
    };
    provider.defaultProtocol = inferDefaultProtocol(id, npm, Object.values(models).map((m) => m.apis), apiHint);
    if (version === 'v2') collectProviderDefaults(provider);
    // The provider-level `api` field is the default endpoint for whichever
    // protocol models.dev / its SDK hint selected. This includes Anthropic-
    // compatible providers such as MiniMax, not only OpenAI-compatible ones.
    if (apiHint && provider.defaultProtocol) provider.defaultBaseUrls[provider.defaultProtocol] = apiHint;
    providers[id] = provider;
  }
  return providers;
}

export function buildCatalogUrl(options: Pick<CatalogOptions, 'useV2' | 'includeProviders' | 'url'>): string {
  if (!options.useV2) return options.url || V1_DEFAULT;
  let url: URL;
  try {
    url = new URL(options.url || V2_DEFAULT);
  } catch {
    return options.url || V2_DEFAULT;
  }
  if (options.includeProviders.length > 0) {
    url.searchParams.set('include', options.includeProviders.join(','));
  }
  return url.toString();
}

function validateSnapshot(value: unknown): CatalogSnapshot | null {
  if (!isRecord(value)) return null;
  if (typeof value.fetchedAt !== 'number' || !isRecord(value.providers)) return null;
  if (!['models.dev-v1', 'models.dev-v2', 'empty'].includes(String(value.source))) return null;
  return value as unknown as CatalogSnapshot;
}

export class CatalogManager extends EventEmitter {
  private options: CatalogOptions;
  private snapshot: CatalogSnapshot;
  private refreshing: Promise<CatalogSnapshot> | null = null;
  private lastAttemptAt: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly cachePath: string;
  private readonly refreshIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private startupPromise: Promise<void> | null = null;

  constructor(dataDir: string, options: CatalogOptions, fetchImpl: typeof fetch = fetch, refreshIntervalMinutes = 15) {
    super();
    this.options = { ...options };
    this.cachePath = path.join(dataDir, 'models-dev-cache.json');
    this.refreshIntervalMs = Math.max(1, refreshIntervalMinutes) * 60_000;
    this.fetchImpl = fetchImpl;
    const endpoint = buildCatalogUrl(options);
    this.snapshot = {
      source: options.useV2 ? 'models.dev-v2' : 'models.dev-v1',
      endpoint,
      fetchedAt: 0,
      providers: {},
      includeProviders: [...options.includeProviders],
      stale: true,
      lastError: null,
    };
  }

  getSnapshot(): CatalogSnapshot {
    return this.snapshot;
  }

  getCachePath(): string {
    return this.cachePath;
  }

  status(): CatalogStatus {
    const snap = this.snapshot;
    const fresh = snap.fetchedAt > 0 && Date.now() - snap.fetchedAt < this.options.ttlMs;
    return {
      source: snap.source,
      endpoint: snap.endpoint,
      fetchedAt: snap.fetchedAt > 0 ? new Date(snap.fetchedAt).toISOString() : null,
      fetchedAtMs: snap.fetchedAt,
      ttlHours: this.options.ttlHours,
      nextRefreshAt: snap.fetchedAt > 0 ? new Date(snap.fetchedAt + this.options.ttlMs).toISOString() : null,
      stale: snap.stale || !fresh,
      lastError: snap.lastError,
      lastAttemptAt: this.lastAttemptAt ? new Date(this.lastAttemptAt).toISOString() : null,
      refreshing: this.refreshing !== null,
      providerCount: Object.keys(snap.providers).length,
      modelCount: Object.values(snap.providers).reduce((sum, p) => sum + Object.keys(p.models).length, 0),
      includeProviders: snap.includeProviders,
    };
  }

  /** Load the last good cache, then refresh when missing or older than the TTL. */
  async init(): Promise<void> {
    if (this.startupPromise) return this.startupPromise;
    this.startupPromise = (async () => {
      await this.loadCache();
      const snap = this.snapshot;
      if (snap.fetchedAt === 0 || Date.now() - snap.fetchedAt >= this.options.ttlMs) {
        await this.refresh(false);
      }
      this.schedule();
    })();
    return this.startupPromise;
  }

  private schedule(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.stopped) return;
    this.timer = setInterval(() => {
      const staleByAge = this.snapshot.fetchedAt === 0 || Date.now() - this.snapshot.fetchedAt >= this.options.ttlMs;
      if (staleByAge || this.snapshot.stale) {
        this.refresh(false).catch(() => undefined);
      }
    }, Math.min(this.refreshIntervalMs, 60_000));
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async loadCache(): Promise<boolean> {
    try {
      const raw = await fs.readFile(this.cachePath, 'utf8');
      const parsed = validateSnapshot(JSON.parse(raw));
      if (!parsed) return false;
      // Keep the configured endpoint/source current, but only trust a cache from
      // the same catalog flavor (v1 and v2 have different provider coverage).
      const expectedSource = this.options.useV2 ? 'models.dev-v2' : 'models.dev-v1';
      if (parsed.source !== expectedSource) return false;
      // Re-apply protocol inference when loading a persisted snapshot so a
      // gateway upgrade fixing protocol detection takes effect immediately
      // without waiting for the 24h TTL or a network refresh.
      for (const provider of Object.values(parsed.providers)) {
        provider.defaultProtocol = inferDefaultProtocol(
          provider.id,
          provider.npm,
          Object.values(provider.models || {}).map((m: CatalogModel) => m.apis || {}),
          provider.apiHint,
        );
        if (provider.apiHint && provider.defaultProtocol) {
          const protocol = provider.defaultProtocol;
          provider.defaultBaseUrls = {
            ...(provider.defaultBaseUrls || {}),
            [protocol]: provider.defaultBaseUrls?.[protocol] || provider.apiHint,
          };
        }
      }
      this.snapshot = {
        ...parsed,
        endpoint: buildCatalogUrl(this.options),
        includeProviders: [...this.options.includeProviders],
        stale: false,
        lastError: null,
      };
      return true;
    } catch {
      return false;
    }
  }

  private async persist(snapshot: CatalogSnapshot): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.cachePath), { recursive: true });
      const tmp = `${this.cachePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(snapshot), 'utf8');
      await fs.rename(tmp, this.cachePath);
    } catch (error) {
      this.emit('warning', `Could not persist models.dev cache: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Refresh from models.dev. On any failure the last successful snapshot stays
   * active and is flagged stale. Concurrent calls share one fetch.
   */
  async refresh(force = true): Promise<CatalogSnapshot> {
    if (this.refreshing) return this.refreshing;
    if (!force) {
      const age = Date.now() - this.snapshot.fetchedAt;
      if (this.snapshot.fetchedAt > 0 && age < this.options.ttlMs && !this.snapshot.stale) return this.snapshot;
    }
    const task = (async (): Promise<CatalogSnapshot> => {
      this.lastAttemptAt = Date.now();
      const endpoint = buildCatalogUrl(this.options);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 45_000);
      timeout.unref?.();
      try {
        const response = await this.fetchImpl(endpoint, {
          headers: { Accept: 'application/json', 'User-Agent': 'ai-provider-gateway/0.1' },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`models.dev returned HTTP ${response.status}`);
        const raw: unknown = await response.json();
        if (!isRecord(raw)) throw new Error('models.dev returned an unexpected JSON shape');
        const providers = normalizeModelsDev(raw, this.options.useV2 ? 'v2' : 'v1');
        if (Object.keys(providers).length === 0) throw new Error('models.dev returned an empty provider catalog');
        const next: CatalogSnapshot = {
          source: this.options.useV2 ? 'models.dev-v2' : 'models.dev-v1',
          endpoint,
          fetchedAt: Date.now(),
          providers,
          includeProviders: [...this.options.includeProviders],
          stale: false,
          lastError: null,
        };
        this.snapshot = next;
        await this.persist(next);
        this.emit('updated', next);
        return next;
      } catch (error) {
        const reason = error instanceof Error
          ? (error.name === 'AbortError' ? 'models.dev request timed out' : error.message)
          : String(error);
        this.snapshot = {
          ...this.snapshot,
          endpoint,
          stale: true,
          lastError: reason,
        };
        this.emit('warning', `models.dev refresh failed: ${reason}`);
        return this.snapshot;
      } finally {
        clearTimeout(timeout);
        this.refreshing = null;
      }
    })();
    this.refreshing = task;
    return task;
  }

  /**
   * Apply new catalog options from a hot-reloaded config. If the endpoint
   * flavor or include list changed, cached data from the old query is dropped
   * (for v2, because different include providers produce different results).
   */
  async reconfigure(options: CatalogOptions): Promise<void> {
    const old = this.options;
    const sameQuery = old.useV2 === options.useV2
      && old.includeProviders.join(',') === options.includeProviders.join(',')
      && (old.url ?? '') === (options.url ?? '');
    this.options = { ...options };
    if (sameQuery) return;
    this.snapshot = {
      ...this.snapshot,
      source: options.useV2 ? 'models.dev-v2' : 'models.dev-v1',
      endpoint: buildCatalogUrl(options),
      providers: {},
      fetchedAt: 0,
      includeProviders: [...options.includeProviders],
      stale: true,
      lastError: null,
    };
    await this.refresh(true);
    this.emit('updated', this.snapshot);
  }
}
