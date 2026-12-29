import type {
  AuthStyle,
  CatalogModel,
  CatalogProvider,
  CatalogSnapshot,
  CustomModelConfig,
  ModelPricing,
  ParsedConfig,
  ProviderConfig,
  ProviderOverrides,
  QuotaConfig,
  UpstreamProtocol,
} from '../types.js';
import { buildRuntimeCredentials, hasAnyCredential, type RuntimeCredentials } from './auth.js';

export interface RuntimeModel {
  providerId: string;
  upstreamId: string;
  catalog: CatalogModel;
  pricing: ModelPricing | null;
}

export type QuotaRuntimeConfig = QuotaConfig;

export interface ProviderRuntime {
  id: string;
  name: string;
  custom: boolean;
  disabled: boolean;
  config: ProviderConfig;
  priority: number;
  weight: number;
  protocol: UpstreamProtocol | null;
  baseUrl: string | null;
  authStyle: AuthStyle;
  headers: Record<string, string>;
  defaultParams: Record<string, unknown>;
  maxTokensField: string;
  timeoutMs: number | null;
  streamIdleTimeoutMs: number | null;
  injectStreamUsage: boolean;
  credentials: RuntimeCredentials;
  quotaConfig: QuotaConfig | undefined;
  models: RuntimeModel[];
  /** All chat models the provider can serve; dedicated /p/<id> endpoints ignore enabled_models filtering. */
  allModels: RuntimeModel[];
  ready: boolean;
  issues: string[];
  credentialConfigured: boolean;
  catalogProvider: CatalogProvider | null;
}

export interface Candidate {
  provider: ProviderRuntime;
  model: RuntimeModel;
}

export interface GatewayModelInfo {
  id: string;
  displayName: string;
  ownedBy: string;
  createdAt: number;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  toolCall?: boolean;
  candidates: Array<{ providerId: string; modelId: string; priority: number }>;
  isAlias?: boolean;
  aliasTarget?: string;
  aliasTargets?: string[];
  isProviderQualified?: boolean;
}

export interface ResolvedRoute {
  requestedModel: string;
  exposedId: string;
  candidates: Candidate[];
  isAlias: boolean;
  aliasUsed?: string;
  pinned: boolean;
}

export const BUILTIN: Record<string, { protocol?: UpstreamProtocol; baseUrl?: string }> = {
  openai: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  'openai-codex': { protocol: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex' },
  'openai-chatgpt': { protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1' },
  'github-copilot': { protocol: 'openai', baseUrl: 'https://api.githubcopilot.com' },
  // models.dev v1 intentionally leaves `api` optional. These well-known
  // providers use OpenAI-compatible endpoints even when the catalog only
  // exposes their native SDK name, so supply gateway-side defaults.
  groq: { protocol: 'openai', baseUrl: 'https://api.groq.com/openai/v1' },
  mistral: { protocol: 'openai', baseUrl: 'https://api.mistral.ai/v1' },
  xai: { protocol: 'openai', baseUrl: 'https://api.x.ai/v1' },
  cerebras: { protocol: 'openai', baseUrl: 'https://api.cerebras.ai/v1' },
  deepinfra: { protocol: 'openai', baseUrl: 'https://api.deepinfra.com/v1/openai' },
  togetherai: { protocol: 'openai', baseUrl: 'https://api.together.xyz/v1' },
  perplexity: { protocol: 'openai', baseUrl: 'https://api.perplexity.ai' },
  google: { protocol: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  venice: { protocol: 'openai', baseUrl: 'https://api.venice.ai/api/v1' },
  aihubmix: { protocol: 'openai', baseUrl: 'https://aihubmix.com/v1' },
};

function isChatType(type: string | undefined): boolean {
  return !type || type === 'chat' || type === 'language' || type === 'text';
}

function catalogModelFromCustom(providerId: string, raw: CustomModelConfig): CatalogModel {
  const name = raw.name;
  const pricing: ModelPricing | null = raw.cost && (raw.cost.input !== undefined || raw.cost.output !== undefined)
    ? {
        input: raw.cost.input ?? 0,
        output: raw.cost.output ?? 0,
        ...(raw.cost.cache_read !== undefined ? { cacheRead: raw.cost.cache_read } : {}),
        ...(raw.cost.cache_write !== undefined ? { cacheWrite: raw.cost.cache_write } : {}),
        currency: 'USD',
        unit: 'per_million_tokens',
      }
    : null;
  return {
    id: name,
    name: raw.display_name ?? name,
    ...(raw.description ? { description: raw.description } : {}),
    type: raw.type ?? 'chat',
    reasoning: raw.reasoning === true,
    toolCall: raw.tool_call !== false,
    attachment: false,
    ...(raw.context_window ? { contextWindow: raw.context_window } : {}),
    ...(raw.max_output_tokens ? { maxOutputTokens: raw.max_output_tokens } : {}),
    pricing,
    deprecated: false,
    apis: {},
    source: 'custom',
  };
}

function resolveProviderProtocol(
  config: ProviderConfig,
  catalogProvider: CatalogProvider | null,
  custom: boolean,
  overrides: ProviderOverrides,
): UpstreamProtocol | null {
  const explicit = overrides.protocol as UpstreamProtocol | undefined;
  if (explicit) return explicit;
  if (custom && config.protocol) return config.protocol as UpstreamProtocol;
  return catalogProvider?.defaultProtocol ?? BUILTIN[config.id]?.protocol ?? null;
}

function resolveProviderBaseUrl(
  config: ProviderConfig,
  protocol: UpstreamProtocol | null,
  catalogProvider: CatalogProvider | null,
  overrides: ProviderOverrides,
): string | null {
  const explicit = overrides.base_url;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim().replace(/\/+$/, '');
  if (typeof config.base_url === 'string' && config.base_url.trim()) return config.base_url.trim().replace(/\/+$/, '');
  if (protocol) {
    const fromCatalog = catalogProvider?.defaultBaseUrls[protocol];
    if (fromCatalog) return fromCatalog.replace(/\/+$/, '');
    if (protocol === 'openai' && catalogProvider?.apiHint) return catalogProvider.apiHint.replace(/\/+$/, '');
  }
  const builtin = BUILTIN[config.id];
  if (builtin?.baseUrl && (builtin.protocol === protocol || (!protocol && catalogProvider === null))) return builtin.baseUrl;
  return null;
}

function buildProviderRuntime(config: ProviderConfig, catalogProvider: CatalogProvider | null, catalog: CatalogSnapshot, settings: ParsedConfig['settings']): ProviderRuntime {
  const custom = config.custom === true;
  const overrides: ProviderOverrides = config.overrides ?? {};
  const issues: string[] = [];
  const sourceProvider = custom ? null : catalogProvider;
  if (!custom && !catalogProvider) {
    if (catalog.fetchedAt === 0) issues.push('models.dev catalog is unavailable; cannot resolve provider metadata yet');
    else issues.push(`Provider "${config.id}" was not found in the models.dev ${catalog.source === 'models.dev-v2' ? 'v2' : 'v1'} catalog`);
  }
  if (!custom && catalogProvider && catalog.source === 'models.dev-v1' && /codex|chatgpt|ai-plan/.test(config.id)) {
    issues.push('This OAuth subscription provider is generally only present in the experimental v2 catalog');
  }
  const protocol = resolveProviderProtocol(config, sourceProvider, custom, overrides);
  let baseUrl = resolveProviderBaseUrl(config, protocol, sourceProvider, overrides);
  if (!protocol) issues.push('No upstream protocol could be inferred; set overrides.protocol to openai, anthropic or openai-responses');
  if (!baseUrl) issues.push('No base_url is available; set overrides.base_url / base_url explicitly');
  if (baseUrl) baseUrl = baseUrl.replace(/\/+$/, '');

  const credentials = buildRuntimeCredentials(config.credentials, overrides as Record<string, unknown>, config.api_key ?? config.credentials?.api_key);
  const authStyle: AuthStyle = overrides.auth ?? (protocol === 'anthropic'
    ? (config.id === 'anthropic' || custom ? 'x-api-key' : 'bearer')
    : 'bearer');
  const credentialConfigured = authStyle === 'none' || hasAnyCredential(credentials);
  if (!credentialConfigured) issues.push('No credential configured; set credentials.api_key / access_token or reference an environment variable');

  const rawModels = new Map<string, CatalogModel>();
  if (custom) {
    for (const raw of config.models ?? []) {
      if (typeof raw === 'string') rawModels.set(raw, catalogModelFromCustom(config.id, { name: raw }));
      else rawModels.set(raw.name, catalogModelFromCustom(config.id, raw));
    }
  } else if (catalogProvider) {
    for (const [id, model] of Object.entries(catalogProvider.models)) rawModels.set(id, model);
  }
  if (!custom) {
    for (const raw of config.models ?? []) {
      const name = typeof raw === 'string' ? raw : raw.name;
      if (name && !rawModels.has(name)) rawModels.set(name, catalogModelFromCustom(config.id, typeof raw === 'string' ? { name: raw } : raw));
    }
  }

  const enabled: string[] = [];
  if (custom) {
    enabled.push(...rawModels.keys());
  } else {
    const rule = config.enabled_models ?? 'all';
    if (rule === 'all') enabled.push(...rawModels.keys());
    else {
      for (const id of rule) {
        if (!rawModels.has(id)) {
          issues.push(`Enabled model "${id}" is not present in the provider's models.dev catalog`);
          continue;
        }
        enabled.push(id);
      }
    }
  }
  const excluded = new Set(config.exclude_models ?? []);
  const allModels: RuntimeModel[] = [];
  for (const [id, model] of rawModels) {
    if (!isChatType(model.type)) {
      issues.push(`Skipped non-chat model "${id}" (type: ${model.type}) because this gateway exposes chat/messages/responses endpoints`);
      continue;
    }
    allModels.push({ providerId: config.id, upstreamId: id, catalog: model, pricing: model.pricing });
  }
  const models: RuntimeModel[] = [];
  for (const id of enabled) {
    if (excluded.has(id)) continue;
    const model = allModels.find((candidate) => candidate.upstreamId === id);
    if (model) models.push(model);
  }
  if (allModels.length === 0) issues.push('No chat models available');

  const maxTokensField = typeof overrides.max_tokens_field === 'string' && overrides.max_tokens_field.trim()
    ? overrides.max_tokens_field.trim()
    : (config.id === 'openai' ? 'max_completion_tokens' : 'max_tokens');

  const quotaConfig: QuotaConfig | undefined = overrides.quota && typeof overrides.quota === 'object'
    ? overrides.quota
    : config.quota;
  const headers = { ...(config.headers ?? {}), ...(overrides.headers ?? {}) };
  const defaultParams = { ...(config.default_params ?? {}), ...(overrides.default_params ?? {}) };
  const timeout = overrides.timeout_ms ?? config.timeout_ms;
  const streamIdle = overrides.stream_idle_timeout_ms ?? config.stream_idle_timeout_ms;

  // A provider is ready only when it has a usable route and credential. Catalog
  // warnings about skipped optional non-chat models do not make it unready.
  const blockingIssues = issues.filter((issue) => !issue.startsWith('Skipped non-chat model'));
  return {
    id: config.id,
    name: config.name ?? sourceProvider?.name ?? config.id,
    custom,
    disabled: config.disabled === true,
    config,
    priority: config.priority ?? 0,
    weight: config.weight ?? 1,
    protocol,
    baseUrl,
    authStyle,
    headers,
    defaultParams,
    maxTokensField,
    timeoutMs: typeof timeout === 'number' ? timeout : null,
    streamIdleTimeoutMs: typeof streamIdle === 'number' ? streamIdle : null,
    injectStreamUsage: overrides.inject_stream_usage !== false,
    credentials,
    quotaConfig,
    models,
    allModels,
    ready: blockingIssues.length === 0 && credentialConfigured && config.disabled !== true,
    issues,
    credentialConfigured,
    catalogProvider: sourceProvider,
  };
}

function sortByPriority(a: Candidate, b: Candidate): number {
  return b.provider.priority - a.provider.priority || a.provider.id.localeCompare(b.provider.id);
}

function epochFromDate(date: string | undefined): number {
  if (date) {
    const ms = Date.parse(date);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return 1750000000;
}

export class RouterState {
  readonly providers = new Map<string, ProviderRuntime>();
  readonly aliases: Record<string, string[]>;
  readonly models: GatewayModelInfo[];
  private readonly bare = new Map<string, Candidate[]>();
  private readonly pinned = new Map<string, Candidate>();
  private readonly dedicatedPinned = new Map<string, Candidate>();
  private readonly modelMap = new Map<string, GatewayModelInfo>();
  readonly catalog: CatalogSnapshot;
  readonly config: ParsedConfig;

  constructor(config: ParsedConfig, catalog: CatalogSnapshot) {
    this.config = config;
    this.catalog = catalog;
    this.aliases = Object.fromEntries(Object.entries(config.modelAliases).map(([alias, targets]) => [alias, [...targets]]));
    for (const pc of config.providers) {
      const cp = pc.custom ? null : catalog.providers[pc.id] ?? null;
      const runtime = buildProviderRuntime(pc, cp, catalog, config.settings);
      this.providers.set(pc.id, runtime);
      if (!runtime.ready) continue;
      for (const model of runtime.models) {
        const candidate: Candidate = { provider: runtime, model };
        const list = this.bare.get(model.upstreamId) ?? [];
        list.push(candidate);
        this.bare.set(model.upstreamId, list);
        this.pinned.set(`${pc.id}/${model.upstreamId}`, candidate);
      }
      for (const model of runtime.allModels) {
        this.dedicatedPinned.set(`${pc.id}/${model.upstreamId}`, { provider: runtime, model });
      }
    }
    for (const list of this.bare.values()) list.sort(sortByPriority);

    const modelMap = new Map<string, GatewayModelInfo>();
    const addInfo = (info: GatewayModelInfo): void => {
      modelMap.set(info.id, info);
    };
    const infoFromCandidate = (id: string, candidate: Candidate, extra: Partial<GatewayModelInfo> = {}): GatewayModelInfo => {
      const c = candidate.model.catalog;
      return {
        id,
        displayName: c.name,
        ownedBy: candidate.provider.id,
        createdAt: epochFromDate(c.releaseDate),
        ...(c.contextWindow !== undefined ? { contextWindow: c.contextWindow } : {}),
        ...(c.maxOutputTokens !== undefined ? { maxOutputTokens: c.maxOutputTokens } : {}),
        reasoning: c.reasoning,
        toolCall: c.toolCall,
        candidates: [{ providerId: candidate.provider.id, modelId: candidate.model.upstreamId, priority: candidate.provider.priority }],
        ...extra,
      };
    };
    for (const [bareId, candidates] of this.bare.entries()) {
      const top = candidates[0]!;
      const info = infoFromCandidate(bareId, top);
      info.candidates = candidates.map((candidate) => ({
        providerId: candidate.provider.id,
        modelId: candidate.model.upstreamId,
        priority: candidate.provider.priority,
      }));
      if (candidates.length > 1) info.ownedBy = 'gateway';
      addInfo(info);
      if (candidates.length > 1 || config.settings.exposeQualifiedModels) {
        for (const candidate of candidates) {
          const qualified = `${candidate.provider.id}/${candidate.model.upstreamId}`;
          addInfo(infoFromCandidate(qualified, candidate, { isProviderQualified: true }));
        }
      }
    }
    for (const [alias, targets] of Object.entries(this.aliases)) {
      const resolved = this.resolveRaw(alias, true, new Set());
      if (!resolved || resolved.length === 0) continue;
      const top = resolved[0]!;
      addInfo(infoFromCandidate(alias, top, {
        displayName: targets.length === 1 ? `${alias} → ${targets[0]}` : `${alias} · ${resolved.length} 个模型候选`,
        ownedBy: resolved.length > 1 ? 'gateway' : top.provider.id,
        isAlias: true,
        aliasTarget: targets.join(' / '),
        aliasTargets: [...targets],
        candidates: resolved.map((candidate) => ({
          providerId: candidate.provider.id,
          modelId: candidate.model.upstreamId,
          priority: candidate.provider.priority,
        })),
      }));
    }
    this.models = [...modelMap.values()];
    for (const info of this.models) this.modelMap.set(info.id, info);
  }

  private resolveRaw(requested: string, preferPinned: boolean, seenAliases: Set<string>): Candidate[] | null {
    const aliasTargets = this.aliases[requested];
    if (aliasTargets && aliasTargets.length > 0 && !seenAliases.has(requested)) {
      const nextSeen = new Set(seenAliases);
      nextSeen.add(requested);
      const combined: Candidate[] = [];
      const seen = new Set<string>();
      for (const target of aliasTargets) {
        const resolved = this.resolveRaw(target, true, nextSeen);
        if (!resolved) continue;
        for (const candidate of resolved) {
          const key = `${candidate.provider.id}/${candidate.model.upstreamId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          combined.push(candidate);
        }
      }
      return combined.length > 0 ? combined.sort(sortByPriority) : null;
    }
    if (preferPinned) {
      const pinned = this.tryPinned(requested);
      if (pinned) return [pinned];
    }
    const bare = this.bare.get(requested);
    if (bare && bare.length > 0) return [...bare];
    const pinned = this.tryPinned(requested);
    return pinned ? [pinned] : null;
  }

  private tryPinned(requested: string): Candidate | null {
    const slash = requested.indexOf('/');
    if (slash <= 0 || slash === requested.length - 1) return null;
    return this.pinned.get(requested) ?? null;
  }

  resolveModel(requested: string, pinnedProvider?: string): ResolvedRoute | null {
    if (pinnedProvider) {
      const provider = this.providers.get(pinnedProvider);
      if (!provider || !provider.ready) return null;
      let modelId = requested;
      if (requested.startsWith(`${pinnedProvider}/`)) modelId = requested.slice(pinnedProvider.length + 1);
      const aliasTargets = this.aliases[requested];
      if (aliasTargets && aliasTargets.length > 0) {
        const dedicatedCandidates: Candidate[] = [];
        const seen = new Set<string>();
        for (const target of aliasTargets) {
          const rawTarget = target.startsWith(`${pinnedProvider}/`) ? target.slice(pinnedProvider.length + 1) : target;
          if (target.includes('/') && !target.startsWith(`${pinnedProvider}/`)) continue;
          const dedicated = this.dedicatedPinned.get(`${pinnedProvider}/${rawTarget}`);
          if (dedicated && !seen.has(rawTarget)) { seen.add(rawTarget); dedicatedCandidates.push(dedicated); }
        }
        if (dedicatedCandidates.length > 0) {
          return { requestedModel: requested, exposedId: requested, candidates: dedicatedCandidates, isAlias: true, aliasUsed: requested, pinned: true };
        }
        const resolved = this.resolveRaw(requested, true, new Set());
        const own = resolved?.filter((candidate) => candidate.provider.id === pinnedProvider);
        if (!own || own.length === 0) return null;
        return {
          requestedModel: requested,
          exposedId: requested,
          candidates: [own[0]!],
          isAlias: true,
          aliasUsed: requested,
          pinned: true,
        };
      }
      const direct = this.dedicatedPinned.get(`${pinnedProvider}/${modelId}`);
      if (!direct) return null;
      return {
        requestedModel: requested,
        exposedId: requested,
        candidates: [direct],
        isAlias: false,
        pinned: true,
      };
    }
    const aliasTargets = this.aliases[requested];
    const seen = new Set<string>([requested]);
    const candidates = this.resolveRaw(requested, false, new Set());
    if (!candidates || candidates.length === 0) return null;
    const isPinnedRequest = candidates.length === 1 && !this.bare.has(requested) && this.tryPinned(requested) !== null && !aliasTargets;
    const exactBareExists = this.bare.has(requested);
    return {
      requestedModel: requested,
      exposedId: requested,
      candidates,
      isAlias: !!aliasTargets,
      ...(aliasTargets ? { aliasUsed: requested } : {}),
      pinned: !!aliasTargets ? false : (isPinnedRequest || (!exactBareExists && candidates.length === 1)),
    };
  }

  listModels(protocol: 'openai' | 'anthropic', pinnedProvider?: string): unknown {
    let infos: GatewayModelInfo[];
    if (pinnedProvider) {
      const provider = this.providers.get(pinnedProvider);
      infos = provider?.ready
        ? provider.allModels.map((model) => ({
            id: model.upstreamId,
            displayName: model.catalog.name,
            ownedBy: provider.id,
            createdAt: epochFromDate(model.catalog.releaseDate),
            ...(model.catalog.contextWindow !== undefined ? { contextWindow: model.catalog.contextWindow } : {}),
            ...(model.catalog.maxOutputTokens !== undefined ? { maxOutputTokens: model.catalog.maxOutputTokens } : {}),
            reasoning: model.catalog.reasoning,
            toolCall: model.catalog.toolCall,
            candidates: [{ providerId: provider.id, modelId: model.upstreamId, priority: provider.priority }],
          }))
        : [];
    } else {
      infos = this.models;
    }
    if (protocol === 'anthropic') {
      const data = infos.map((info) => ({
        type: 'model',
        id: info.id,
        display_name: info.displayName,
        created_at: new Date(info.createdAt * 1000).toISOString(),
        ...(info.contextWindow !== undefined ? { context_window: info.contextWindow } : {}),
        ...(info.maxOutputTokens !== undefined ? { max_output_tokens: info.maxOutputTokens } : {}),
      }));
      return {
        data,
        has_more: false,
        first_id: data[0]?.id ?? null,
        last_id: data[data.length - 1]?.id ?? null,
      };
    }
    return {
      object: 'list',
      data: infos.map((info) => ({
        id: info.id,
        object: 'model',
        created: info.createdAt,
        owned_by: info.ownedBy,
        ...(info.contextWindow !== undefined ? { context_window: info.contextWindow } : {}),
        ...(info.maxOutputTokens !== undefined ? { max_output_tokens: info.maxOutputTokens } : {}),
        ...(info.reasoning !== undefined ? { reasoning: info.reasoning } : {}),
        ...(info.toolCall !== undefined ? { tool_call: info.toolCall } : {}),
      })),
    };
  }
}

export function buildRouter(config: ParsedConfig, catalog: CatalogSnapshot): RouterState {
  return new RouterState(config, catalog);
}
