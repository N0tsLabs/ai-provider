export type UpstreamProtocol = 'openai' | 'anthropic' | 'openai-responses';
export type ClientProtocol = 'openai-chat' | 'openai-responses' | 'anthropic';
export type ProtocolFamily = 'openai' | 'anthropic';

export interface ModelPricing {
  /** USD per million input tokens (uncached). */
  input: number;
  /** USD per million output tokens. */
  output: number;
  /** USD per million cached input tokens read. Falls back to input price when absent. */
  cacheRead?: number;
  /** USD per million cache-write tokens. Falls back to input price when absent. */
  cacheWrite?: number;
  currency: 'USD';
  unit: 'per_million_tokens';
}

export interface CatalogApi {
  baseUrl?: string;
  recommended?: boolean;
}

export interface CatalogModel {
  id: string;
  name: string;
  description?: string;
  family?: string;
  type: string;
  reasoning: boolean;
  toolCall: boolean;
  attachment: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing: ModelPricing | null;
  releaseDate?: string;
  deprecated: boolean;
  canonicalId?: string;
  apis: Partial<Record<UpstreamProtocol, CatalogApi>>;
  source: 'models.dev' | 'custom';
}

export interface CatalogProvider {
  id: string;
  name: string;
  doc?: string;
  env: string[];
  apiHint?: string;
  npm?: string;
  defaultProtocol?: UpstreamProtocol;
  defaultBaseUrls: Partial<Record<UpstreamProtocol, string>>;
  models: Record<string, CatalogModel>;
  sourceVersion: 'v1' | 'v2' | 'custom';
}

export interface CatalogSnapshot {
  source: 'models.dev-v1' | 'models.dev-v2' | 'empty';
  endpoint: string;
  fetchedAt: number;
  providers: Record<string, CatalogProvider>;
  includeProviders: string[];
  stale: boolean;
  lastError: string | null;
}

export interface CatalogStatus {
  source: CatalogSnapshot['source'];
  endpoint: string;
  fetchedAt: string | null;
  fetchedAtMs: number;
  ttlHours: number;
  nextRefreshAt: string | null;
  stale: boolean;
  lastError: string | null;
  lastAttemptAt: string | null;
  refreshing: boolean;
  providerCount: number;
  modelCount: number;
  includeProviders: string[];
}

export type AuthStyle = 'bearer' | 'x-api-key' | 'raw' | 'none';

export interface QuotaWindowConfig {
  id: string;
  label: string;
  /** Dot/bracket path to the used numeric value. */
  path: string;
  /** A fixed cap, or a path to one. For unit "percent", omitted means 100. */
  limit?: number;
  limit_path?: string;
  unit?: 'percent' | 'tokens' | 'requests' | 'usd' | string;
  reset_path?: string;
  duration_seconds?: number;
}

export interface QuotaConfig {
  adapter?: string;
  endpoint?: string;
  method?: string;
  body?: unknown;
  content_type?: string;
  headers?: Record<string, string>;
  auth?: AuthStyle | 'header' | 'query';
  /** Header name when auth is "header" (default X-API-Key). */
  auth_header?: string;
  /** Optional prefix for bearer / x-api-key / header auth (e.g. "Token"). */
  auth_prefix?: string;
  /** Query parameter name when auth is "query" (default key). */
  auth_query?: string;
  /** Dedicated read-only credential; falls back to the provider key when empty. */
  api_key?: string;
  currency?: string;
  timeout_ms?: number;
  /** Multiply raw numeric values by this factor (e.g. 0.0001 for 1/10000 units). */
  scale?: number;
  balance?: {
    path: string;
    label?: string;
    currency?: string;
    currency_path?: string;
    breakdown?: Record<string, string>;
  };
  plan_path?: string;
  windows?: QuotaWindowConfig[];
  [key: string]: unknown;
}

export interface CredentialsConfig {
  api_key?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: string | number;
  token_url?: string;
  client_id?: string;
  client_secret?: string;
  account_id?: string;
  scope?: string;
  [key: string]: unknown;
}

export interface ProviderOverrides {
  base_url?: string;
  protocol?: string;
  api_key?: string;
  auth?: AuthStyle;
  headers?: Record<string, string>;
  default_params?: Record<string, unknown>;
  max_tokens_field?: string;
  reasoning_field?: string;
  timeout_ms?: number;
  stream_idle_timeout_ms?: number;
  inject_stream_usage?: boolean;
  quota?: QuotaConfig;
  [key: string]: unknown;
}

export interface CustomModelConfig {
  name: string;
  display_name?: string;
  description?: string;
  type?: string;
  reasoning?: boolean;
  tool_call?: boolean;
  context_window?: number;
  max_output_tokens?: number;
  cost?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
  };
}

export interface ProviderConfig {
  id: string;
  name?: string;
  custom?: boolean;
  disabled?: boolean;
  credentials?: CredentialsConfig;
  enabled_models?: 'all' | string[];
  exclude_models?: string[];
  priority?: number;
  weight?: number;
  model_aliases?: Record<string, string>;
  overrides?: ProviderOverrides;
  // Flat aliases for custom providers, matching the documented example.
  base_url?: string;
  protocol?: string;
  api_key?: string;
  auth?: AuthStyle;
  headers?: Record<string, string>;
  default_params?: Record<string, unknown>;
  timeout_ms?: number;
  stream_idle_timeout_ms?: number;
  models?: Array<string | CustomModelConfig>;
  quota?: QuotaConfig;
}

export interface GatewayConfig {
  host?: string;
  port?: number;
  data_dir?: string;
  client_keys?: string[];
  expose_qualified_models?: boolean;
  request_timeout_ms?: number;
  stream_idle_timeout_ms?: number;
  catalog_refresh_interval_minutes?: number;
  quota_ttl_seconds?: number;
  catalog?: {
    use_v2?: boolean;
    include_providers?: string[];
    ttl_hours?: number;
  };
}

export interface GatewaySettings {
  host: string;
  port: number;
  dataDir: string;
  clientKeys: string[];
  exposeQualifiedModels: boolean;
  requestTimeoutMs: number;
  streamIdleTimeoutMs: number;
  quotaTtlMs: number;
  catalog: CatalogOptions;
}

export interface CatalogOptions {
  useV2: boolean;
  includeProviders: string[];
  ttlMs: number;
  ttlHours: number;
  url?: string;
}

export interface ParsedConfig {
  raw: Record<string, unknown>;
  rawYaml: string;
  settings: GatewaySettings;
  providers: ProviderConfig[];
  modelAliases: Record<string, string[]>;
  sourcePath: string;
}

export interface Usage {
  /** Total input tokens, including cached reads and cache writes when reported. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  /** Some OpenCode-compatible endpoints report an actual request cost. */
  reportedCostUsd: number | null;
}

export type PricingStatus = 'estimated' | 'free' | 'unpriced' | 'no_usage' | 'upstream_reported';

export interface CostResult {
  costUsd: number | null;
  pricingStatus: PricingStatus;
  inputCostUsd: number | null;
  outputCostUsd: number | null;
  cacheReadCostUsd: number | null;
  cacheWriteCostUsd: number | null;
}
