import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type {
  AuthStyle,
  CatalogOptions,
  CredentialsConfig,
  CustomModelConfig,
  GatewaySettings,
  ParsedConfig,
  ProviderConfig,
  ProviderOverrides,
  QuotaConfig,
  UpstreamProtocol,
} from '../types.js';

export const SECRET_SENTINEL = '__GATEWAY_SECRET_PRESERVED__';

export class ConfigValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(issues.join('; '));
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

type Obj = Record<string, unknown>;
function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => clone(v)) as unknown as T;
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    return out as T;
  }
  return value;
}

/** Expand ${VAR} and ${VAR:-fallback}. Unset variables become empty strings. */
export function interpolateEnv(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback: string | undefined) => {
      const resolved = env[name];
      if (resolved !== undefined) return resolved;
      return fallback ?? '';
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolateEnv(v, env));
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateEnv(v, env);
    return out;
  }
  return value;
}

export function normalizeUpstreamProtocol(value: unknown): UpstreamProtocol | undefined {
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case 'openai':
    case 'openai-chat':
    case 'chat-completions':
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

function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
  }
  return fallback;
}

function positiveNumber(value: unknown, label: string, issues: string[], fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    issues.push(`${label} must be a positive number`);
    return fallback;
  }
  return n;
}

function stringArray(value: unknown, label: string, issues: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    issues.push(`${label} must be a list of strings`);
    return [];
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim()) {
      issues.push(`${label} entries must be non-empty strings`);
      continue;
    }
    out.push(entry.trim());
  }
  return out;
}

function optionalStringMap(value: unknown, label: string, issues: string[]): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObj(value)) {
    issues.push(`${label} must be a mapping of string keys to string values`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
    else issues.push(`${label}.${k} must be a string`);
  }
  return out;
}

function parseCredentials(raw: unknown, issues: string[], label: string): CredentialsConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) {
    issues.push(`${label}.credentials must be a mapping`);
    return undefined;
  }
  const out: CredentialsConfig = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

function parseCustomModels(raw: unknown, issues: string[], label: string): CustomModelConfig[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push(`${label}.models must be a list`);
    return [];
  }
  const out: CustomModelConfig[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    let model: CustomModelConfig;
    if (typeof entry === 'string') model = { name: entry.trim() };
    else if (isObj(entry)) {
      const name = entry.name ?? entry.id;
      if (typeof name !== 'string' || !name.trim()) {
        issues.push(`${label}.models[${i}].name is required`);
        continue;
      }
      model = { name: name.trim() };
      if (typeof entry.display_name === 'string') model.display_name = entry.display_name;
      if (typeof entry.description === 'string') model.description = entry.description;
      if (typeof entry.type === 'string') model.type = entry.type;
      if (typeof entry.reasoning === 'boolean') model.reasoning = entry.reasoning;
      if (typeof entry.tool_call === 'boolean') model.tool_call = entry.tool_call;
      if (entry.context_window !== undefined) {
        const n = Number(entry.context_window);
        if (Number.isFinite(n) && n > 0) model.context_window = n;
        else issues.push(`${label}.models[${i}].context_window must be a positive number`);
      }
      if (entry.max_output_tokens !== undefined) {
        const n = Number(entry.max_output_tokens);
        if (Number.isFinite(n) && n > 0) model.max_output_tokens = n;
        else issues.push(`${label}.models[${i}].max_output_tokens must be a positive number`);
      }
      if (isObj(entry.cost)) {
        const cost: NonNullable<CustomModelConfig['cost']> = {};
        for (const key of ['input', 'output', 'cache_read', 'cache_write'] as const) {
          if (entry.cost[key] === undefined) continue;
          const n = Number(entry.cost[key]);
          if (Number.isFinite(n) && n >= 0) cost[key] = n;
          else issues.push(`${label}.models[${i}].cost.${key} must be a non-negative number`);
        }
        model.cost = cost;
      }
    } else {
      issues.push(`${label}.models[${i}] must be a model name or mapping`);
      continue;
    }
    if (!model.name) {
      issues.push(`${label}.models[${i}] must have a non-empty name`);
      continue;
    }
    if (seen.has(model.name)) {
      issues.push(`${label}.models contains duplicate model "${model.name}"`);
      continue;
    }
    seen.add(model.name);
    out.push(model);
  }
  return out;
}

function parseProviders(raw: unknown, issues: string[]): ProviderConfig[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push('providers must be a list');
    return [];
  }
  const out: ProviderConfig[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index];
    const label = `providers[${index}]`;
    if (!isObj(entry)) {
      issues.push(`${label} must be a mapping`);
      continue;
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) {
      issues.push(`${label}.id is required`);
      continue;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) {
      issues.push(`${label}.id "${id}" must use only letters, digits, dot, underscore or hyphen`);
      continue;
    }
    if (ids.has(id)) {
      issues.push(`providers contains duplicate id "${id}"`);
      continue;
    }
    ids.add(id);
    const providerLabel = `providers.${id}`;
    const custom = entry.custom === true;
    const p: ProviderConfig = { id, ...(custom ? { custom: true } : {}) };
    if (typeof entry.name === 'string' && entry.name.trim()) p.name = entry.name.trim();
    if (entry.disabled !== undefined) {
      if (typeof entry.disabled !== 'boolean') issues.push(`${providerLabel}.disabled must be a boolean`);
      else if (entry.disabled) p.disabled = true;
    }
    const credentials = parseCredentials(entry.credentials, issues, providerLabel);
    if (credentials) p.credentials = credentials;

    if (custom) {
      if (typeof entry.base_url !== 'string' || !entry.base_url.trim()) {
        issues.push(`${providerLabel}.base_url is required for custom providers`);
      } else {
        p.base_url = entry.base_url.trim().replace(/\/+$/, '');
      }
      const protocol = normalizeUpstreamProtocol(entry.protocol ?? (isObj(entry.overrides) ? entry.overrides.protocol : undefined));
      if (!protocol) {
        issues.push(`${providerLabel}.protocol must be one of openai, anthropic, openai-responses for custom providers`);
      } else {
        p.protocol = protocol;
      }
      p.models = parseCustomModels(entry.models, issues, providerLabel);
      if (entry.api_key !== undefined) p.api_key = String(entry.api_key ?? '');
    } else {
      // Optional supplemental models discovered from the live upstream
      // /models endpoint. Catalog entries remain authoritative for metadata
      // and pricing; these only make directory-missing live IDs explicitly
      // selectable without turning the provider into a fully custom one.
      if (entry.models !== undefined) {
        p.models = parseCustomModels(entry.models, issues, providerLabel);
      }
      if (entry.enabled_models === undefined) p.enabled_models = 'all';
      else if (entry.enabled_models === 'all') p.enabled_models = 'all';
      else if (Array.isArray(entry.enabled_models)) {
        p.enabled_models = stringArray(entry.enabled_models, `${providerLabel}.enabled_models`, issues);
      } else {
        issues.push(`${providerLabel}.enabled_models must be "all" or a list of model IDs`);
        p.enabled_models = [];
      }
      if (entry.exclude_models !== undefined) {
        p.exclude_models = stringArray(entry.exclude_models, `${providerLabel}.exclude_models`, issues);
      }
    }
    if (entry.priority !== undefined) {
      const n = Number(entry.priority);
      if (Number.isFinite(n)) p.priority = n;
      else issues.push(`${providerLabel}.priority must be a number`);
    }
    if (entry.weight !== undefined) {
      const n = Number(entry.weight);
      if (Number.isFinite(n) && n > 0) p.weight = n;
      else issues.push(`${providerLabel}.weight must be a positive number`);
    }
    if (entry.model_aliases !== undefined) {
      p.model_aliases = optionalStringMap(entry.model_aliases, `${providerLabel}.model_aliases`, issues);
    }
    if (entry.overrides !== undefined) {
      if (!isObj(entry.overrides)) issues.push(`${providerLabel}.overrides must be a mapping`);
      else p.overrides = clone(entry.overrides) as ProviderOverrides;
    }
    const overrides: ProviderOverrides = p.overrides ?? {};
    if (entry.base_url !== undefined) overrides.base_url = typeof entry.base_url === 'string' ? entry.base_url.trim().replace(/\/+$/, '') : entry.base_url as string;
    if (entry.protocol !== undefined) {
      const protocol = normalizeUpstreamProtocol(entry.protocol);
      if (!protocol) issues.push(`${providerLabel}.protocol must be openai, anthropic or openai-responses`);
      else overrides.protocol = protocol;
    }
    if (isObj(entry.overrides) && entry.overrides.protocol !== undefined) {
      const protocol = normalizeUpstreamProtocol(entry.overrides.protocol);
      if (!protocol) issues.push(`${providerLabel}.overrides.protocol must be openai, anthropic or openai-responses`);
      else overrides.protocol = protocol;
    }
    if (entry.api_key !== undefined && objectOrUndefined(entry.api_key) === undefined) overrides.api_key = String(entry.api_key ?? '');
    if (entry.auth !== undefined) {
      if (['bearer', 'x-api-key', 'raw', 'none'].includes(String(entry.auth))) overrides.auth = entry.auth as AuthStyle;
      else issues.push(`${providerLabel}.auth must be bearer, x-api-key, raw or none`);
    }
    if (entry.headers !== undefined) overrides.headers = optionalStringMap(entry.headers, `${providerLabel}.headers`, issues) ?? {};
    else if (overrides.headers !== undefined) overrides.headers = optionalStringMap(overrides.headers, `${providerLabel}.overrides.headers`, issues) ?? {};
    if (entry.default_params !== undefined) {
      if (isObj(entry.default_params)) overrides.default_params = clone(entry.default_params);
      else issues.push(`${providerLabel}.default_params must be a mapping`);
    }
    for (const key of ['timeout_ms', 'stream_idle_timeout_ms'] as const) {
      const source = entry[key] ?? (isObj(entry.overrides) ? entry.overrides[key] : undefined);
      if (source !== undefined) {
        const n = Number(source);
        if (Number.isFinite(n) && n > 0) overrides[key] = n;
        else issues.push(`${providerLabel}.${key} must be a positive number`);
      }
    }
    if (entry.quota !== undefined) {
      if (isObj(entry.quota)) overrides.quota = clone(entry.quota) as QuotaConfig;
      else issues.push(`${providerLabel}.quota must be a mapping`);
    }
    if (overrides.quota !== undefined && !isObj(overrides.quota)) {
      issues.push(`${providerLabel}.overrides.quota must be a mapping`);
      delete overrides.quota;
    }
    if (Object.keys(overrides).length > 0) p.overrides = overrides;
    out.push(p);
  }
  return out;
}

function objectOrUndefined(value: unknown): Obj | undefined {
  return isObj(value) ? value : undefined;
}

function parseAliasTarget(target: unknown, label: string, issues: string[]): string | null {
  if (typeof target === 'string' && target.trim()) return target.trim();
  if (isObj(target)) {
    const provider = typeof target.provider === 'string' ? target.provider.trim() : '';
    const model = typeof target.model === 'string' ? target.model.trim() : '';
    if (provider && model) return `${provider}/${model}`;
    issues.push(`${label} needs string target or {provider, model}`);
    return null;
  }
  issues.push(`${label} must be a target model string, {provider, model}, or a list of targets`);
  return null;
}

/** Single target (backward compatible) or an array of targets (many-to-one alias group). */
function parseAliases(raw: unknown, issues: string[]): Record<string, string[]> {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) {
    issues.push('model_aliases must be a mapping');
    return {};
  }
  const out: Record<string, string[]> = {};
  for (const [alias, value] of Object.entries(raw)) {
    if (!alias.trim()) {
      issues.push('model_aliases keys must be non-empty');
      continue;
    }
    const entries = Array.isArray(value) ? value : [value];
    const targets: string[] = [];
    if (entries.length === 0) issues.push(`model_aliases.${alias} must contain at least one target`);
    for (let index = 0; index < entries.length; index++) {
      const target = parseAliasTarget(entries[index], Array.isArray(value) ? `model_aliases.${alias}[${index}]` : `model_aliases.${alias}`, issues);
      if (target && !targets.includes(target)) targets.push(target);
    }
    if (targets.length > 0) out[alias.trim()] = targets;
    else if (entries.length > 0) issues.push(`model_aliases.${alias} has no valid targets`);
  }
  return out;
}

function resolveCatalogOptions(gateway: Obj, env: NodeJS.ProcessEnv): CatalogOptions {
  const yamlCatalog = isObj(gateway.catalog) ? gateway.catalog : {};
  const useV2 = env.USE_MODELS_DEV_V2 !== undefined
    ? parseBoolean(env.USE_MODELS_DEV_V2, false)
    : parseBoolean(yamlCatalog.use_v2, false);
  const includeRaw = env.INCLUDE_PROVIDERS !== undefined
    ? env.INCLUDE_PROVIDERS.split(',').map((s) => s.trim()).filter(Boolean)
    : Array.isArray(yamlCatalog.include_providers)
      ? yamlCatalog.include_providers.filter((s): s is string => typeof s === 'string').map((s) => s.trim()).filter(Boolean)
      : [];
  const ttlCandidate = env.MODELS_DEV_TTL_HOURS ?? yamlCatalog.ttl_hours ?? 24;
  const ttlHours = Number(ttlCandidate);
  const safeTtlHours = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : 24;
  const url = env.MODELS_DEV_URL?.trim() || undefined;
  return {
    useV2,
    includeProviders: includeRaw,
    ttlHours: safeTtlHours,
    ttlMs: safeTtlHours * 3_600_000,
    ...(url ? { url } : {}),
  };
}

export interface LoadConfigOptions {
  sourcePath?: string;
  env?: NodeJS.ProcessEnv;
}

export function parseConfigText(text: string, options: LoadConfigOptions = {}): ParsedConfig {
  let rawParsed: unknown;
  try {
    rawParsed = YAML.parse(text);
  } catch (error) {
    throw new ConfigValidationError([`Invalid YAML: ${error instanceof Error ? error.message : String(error)}`]);
  }
  if (!isObj(rawParsed)) throw new ConfigValidationError(['Configuration root must be a YAML mapping']);
  const env = options.env ?? process.env;
  const effective = interpolateEnv(rawParsed, env) as Obj;
  const issues: string[] = [];
  const gatewayRaw = effective.gateway === undefined ? {} : effective.gateway;
  if (!isObj(gatewayRaw)) throw new ConfigValidationError(['gateway must be a mapping']);
  const gateway = gatewayRaw;
  const sourcePath = options.sourcePath ?? path.resolve(process.env.CONFIG_FILE || 'config.yaml');
  const baseDir = path.dirname(sourcePath);
  // Explicit process environment wins over YAML for deployment-level listener
  // settings. This lets the Docker image reuse config.example.yaml while
  // binding 0.0.0.0 and storing SQLite in the /data volume.
  const host = (env.GATEWAY_HOST && env.GATEWAY_HOST.trim()) || (typeof gateway.host === 'string' && gateway.host.trim()) || '127.0.0.1';
  const portValue = env.GATEWAY_PORT ?? env.PORT ?? gateway.port ?? 8787;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) issues.push('gateway.port must be an integer between 1 and 65535');
  const dataDirRaw = env.GATEWAY_DATA_DIR || env.DATA_DIR || (typeof gateway.data_dir === 'string' && gateway.data_dir.trim()) || './data';
  const dataDir = path.isAbsolute(dataDirRaw) ? dataDirRaw : path.resolve(baseDir, dataDirRaw);
  // Normal deployments keep client keys in .env. YAML client_keys remains
  // supported for old configs and advanced multi-key setups.
  const rawClientKeys = gateway.client_keys ?? effective.client_keys
    ?? [env.GATEWAY_CLIENT_KEY, env.GATEWAY_CLIENT_KEY_2].filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  const clientKeys: string[] = [];
  if (rawClientKeys !== undefined) {
    if (!Array.isArray(rawClientKeys)) {
      issues.push('gateway.client_keys must be a list of strings');
    } else {
      for (const entry of rawClientKeys) {
        if (typeof entry !== 'string') issues.push('gateway.client_keys entries must be strings');
        else if (entry.trim() !== '') clientKeys.push(entry.trim());
        // Empty entries are intentionally ignored: they usually come from an
        // optional ${SECONDARY_KEY:-} reference that is not configured yet.
      }
    }
  }
  if (clientKeys.length === 0) issues.push('gateway.client_keys must contain at least one resolved client key');
  // Administrator authentication is intentionally not stored in config.yaml or
  // .env: the user sets the password in the browser on first use and only a
  // salted hash is persisted under the data directory.
  const requestTimeoutMs = positiveNumber(gateway.request_timeout_ms, 'gateway.request_timeout_ms', issues, 120_000);
  const streamIdleTimeoutMs = positiveNumber(gateway.stream_idle_timeout_ms, 'gateway.stream_idle_timeout_ms', issues, 120_000);
  const quotaTtlSeconds = positiveNumber(gateway.quota_ttl_seconds ?? env.QUOTA_TTL_SECONDS, 'gateway.quota_ttl_seconds', issues, 120);
  const providers = parseProviders(effective.providers, issues);
  const modelAliases = parseAliases(effective.model_aliases, issues);

  // Provider-scoped aliases become global aliases targeting that provider.
  for (const provider of providers) {
    if (!provider.model_aliases) continue;
    for (const [alias, model] of Object.entries(provider.model_aliases)) {
      if (!alias.trim() || !model.trim()) continue;
      const target = `${provider.id}/${model}`;
      const existing = modelAliases[alias];
      if (existing && !(existing.length === 1 && existing[0] === target)) {
        issues.push(`Alias "${alias}" is defined more than once`);
      } else if (!existing) {
        modelAliases[alias] = [target];
      }
    }
  }

  if (issues.length > 0) throw new ConfigValidationError(issues);
  const settings: GatewaySettings = {
    host,
    port,
    dataDir,
    clientKeys,
    exposeQualifiedModels: gateway.expose_qualified_models === true,
    requestTimeoutMs,
    streamIdleTimeoutMs,
    quotaTtlMs: quotaTtlSeconds * 1000,
    catalog: resolveCatalogOptions(gateway, env),
  };
  // Never persist interpolated secrets in the effective raw template: keep the
  // env-expanded runtime copy, while callers keep raw YAML separately for edits.
  const rawCopy = clone(effective);
  return {
    raw: rawCopy,
    rawYaml: text,
    settings,
    providers,
    modelAliases,
    sourcePath,
  };
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, '');
  return [
    'apikey', 'accesstoken', 'refreshtoken', 'clientsecret', 'adminkey', 'clientkeys',
    'authorization', 'cookie', 'xapikey', 'token', 'secret', 'password',
  ].includes(normalized) || normalized.endsWith('apikey') || normalized.endsWith('token') || normalized.endsWith('secret');
}

function redactSensitiveValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value === '' || /\$\{[A-Za-z_][A-Za-z0-9_]*/.test(value)) return value;
    return SECRET_SENTINEL;
  }
  if (Array.isArray(value)) return value.map((v) => redactSensitiveValue(v));
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactSensitiveValue(v);
    return out;
  }
  return value;
}

export function redactConfigObject(value: unknown, parentKey = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => redactConfigObject(v, parentKey));
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKey(k) || (parentKey.toLowerCase() === 'headers' && /auth|key|token|secret|cookie/i.test(k))) {
        out[k] = redactSensitiveValue(v);
      } else {
        out[k] = redactConfigObject(v, k);
      }
    }
    return out;
  }
  return value;
}

export function redactedConfigYaml(text: string): string {
  const parsed: unknown = YAML.parse(text);
  return YAML.stringify(redactConfigObject(parsed), { lineWidth: 0 });
}

export function restoreRedactedSecrets(value: unknown, previous: unknown, keyName = ''): unknown {
  if (typeof value === 'string' && value === SECRET_SENTINEL) {
    if (previous === undefined || previous === null) {
      throw new ConfigValidationError([`A redacted secret placeholder appears in a new field (${keyName || 'unknown'}); enter the actual value or an environment reference`]);
    }
    return clone(previous);
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => restoreRedactedSecrets(
      entry,
      Array.isArray(previous) ? previous[index] : undefined,
      `${keyName}[${index}]`,
    ));
  }
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = restoreRedactedSecrets(v, isObj(previous) ? previous[k] : undefined, keyName ? `${keyName}.${k}` : k);
    }
    return out;
  }
  return value;
}

export interface ReloadResult {
  ok: boolean;
  error?: string;
  version: number;
  changed: boolean;
  at: string;
}

/** Owns the active config and performs atomic validate-before-swap hot reloads. */
export class ConfigManager extends EventEmitter {
  private config: ParsedConfig;
  private rawTemplate: unknown;
  private version = 1;
  private lastError: string | null = null;
  private lastReloadAt: string | null = null;
  private watchers: fs.FSWatcher[] = [];
  private fileWatcher: fs.StatWatcher | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private reloading: Promise<ReloadResult> | null = null;
  private stopped = false;
  readonly configPath: string;

  constructor(configPath: string, config: ParsedConfig, rawTemplate: unknown) {
    super();
    this.configPath = configPath;
    this.config = config;
    this.rawTemplate = rawTemplate;
  }

  static async load(configPath: string): Promise<ConfigManager> {
    const resolved = path.resolve(configPath);
    let text: string;
    try {
      text = await fsp.readFile(resolved, 'utf8');
    } catch (error) {
      throw new ConfigValidationError([`Cannot read config file ${resolved}: ${error instanceof Error ? error.message : String(error)}`]);
    }
    const parsed = parseConfigText(text, { sourcePath: resolved, env: process.env });
    const rawTemplate = YAML.parse(text) as unknown;
    return new ConfigManager(resolved, parsed, rawTemplate);
  }

  getConfig(): ParsedConfig {
    return this.config;
  }

  getVersion(): number {
    return this.version;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getLastReloadAt(): string | null {
    return this.lastReloadAt;
  }

  getRedactedYaml(): string {
    return YAML.stringify(redactConfigObject(this.rawTemplate), { lineWidth: 0 });
  }

  /** Redacted, structured view of the raw config for the visual editor. */
  getRedactedDocument(): Record<string, unknown> {
    return clone(redactConfigObject(this.rawTemplate)) as Record<string, unknown>;
  }

  /**
   * Save a structured document edited in the visual panel. Redacted secret
   * sentinels are restored from the same paths in the previous raw document
   * before validation, so unchanged provider keys are never lost.
   */
  async saveDocument(proposed: unknown, expectedVersion?: number): Promise<ReloadResult> {
    const at = new Date().toISOString();
    if (expectedVersion !== undefined && expectedVersion !== this.version) {
      const message = `配置已被其他修改更新（当前 v${this.version}，提交基于 v${expectedVersion}）。请重新加载后再保存。`;
      this.lastError = message;
      return { ok: false, error: message, version: this.version, changed: false, at };
    }
    try {
      if (!isObj(proposed)) throw new ConfigValidationError(['Configuration document must be an object']);
      const restored = restoreRedactedSecrets(proposed, this.rawTemplate) as unknown;
      const candidateText = YAML.stringify(restored, { lineWidth: 0 });
      const candidate = parseConfigText(candidateText, { sourcePath: this.configPath, env: process.env });
      await this.writeAtomic(candidateText);
      this.apply(candidate, restored, candidateText);
      return { ok: true, version: this.version, changed: true, at };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      return { ok: false, error: message, version: this.version, changed: false, at };
    }
  }

  /** Validate and save YAML from the admin editor, preserving redacted secrets. */
  async saveYaml(proposedText: string): Promise<ReloadResult> {
    const at = new Date().toISOString();
    try {
      let proposedRaw: unknown;
      try {
        proposedRaw = YAML.parse(proposedText);
      } catch (error) {
        throw new ConfigValidationError([`Invalid YAML: ${error instanceof Error ? error.message : String(error)}`]);
      }
      if (!isObj(proposedRaw)) throw new ConfigValidationError(['Configuration root must be a mapping']);
      const restored = restoreRedactedSecrets(proposedRaw, this.rawTemplate) as unknown;
      const candidateText = YAML.stringify(restored, { lineWidth: 0 });
      const candidate = parseConfigText(candidateText, { sourcePath: this.configPath, env: process.env });
      await this.writeAtomic(candidateText);
      this.apply(candidate, restored, candidateText);
      return { ok: true, version: this.version, changed: true, at };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      return { ok: false, error: message, version: this.version, changed: false, at };
    }
  }

  private apply(parsed: ParsedConfig, rawTemplate: unknown, rawYaml: string): void {
    const previousSettings = this.config.settings;
    this.config = { ...parsed, rawYaml };
    this.rawTemplate = rawTemplate;
    this.version += 1;
    this.lastError = null;
    this.lastReloadAt = new Date().toISOString();
    this.emit('reloaded', this.config, previousSettings);
  }

  private async writeAtomic(text: string): Promise<void> {
    const directory = path.dirname(this.configPath);
    await fsp.mkdir(directory, { recursive: true });
    const temp = path.join(directory, `.${path.basename(this.configPath)}.${process.pid}.${Date.now()}.tmp`);
    await fsp.writeFile(temp, text, 'utf8');
    await fsp.rename(temp, this.configPath);
  }

  /** Re-read the YAML file. Invalid files never replace the active configuration. */
  async reloadFromDisk(reason = 'manual'): Promise<ReloadResult> {
    if (this.reloading) return this.reloading;
    const task = (async (): Promise<ReloadResult> => {
      const at = new Date().toISOString();
      try {
        const text = await fsp.readFile(this.configPath, 'utf8');
        if (text === this.config.rawYaml) {
          return { ok: true, version: this.version, changed: false, at };
        }
        const parsed = parseConfigText(text, { sourcePath: this.configPath, env: process.env });
        const rawTemplate = YAML.parse(text) as unknown;
        this.apply(parsed, rawTemplate, text);
        this.emit('reload-reason', reason);
        return { ok: true, version: this.version, changed: true, at };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.lastError = message;
        this.lastReloadAt = at;
        this.emit('reload-error', message);
        return { ok: false, error: message, version: this.version, changed: false, at };
      }
    })();
    this.reloading = task;
    try {
      return await task;
    } finally {
      this.reloading = null;
    }
  }

  private scheduleReload(reason: string): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      if (!this.stopped) this.reloadFromDisk(reason).catch(() => undefined);
    }, 250);
    this.debounce.unref?.();
  }

  watch(): void {
    if (this.stopped) return;
    const directory = path.dirname(this.configPath);
    const basename = path.basename(this.configPath);
    try {
      const watcher = fs.watch(directory, { persistent: false }, (_event, filename) => {
        if (!filename || filename.toString() === basename) this.scheduleReload('fs-watch');
      });
      watcher.on('error', () => undefined);
      this.watchers.push(watcher);
    } catch {
      // Polling below still handles platforms/filesystems without fs.watch.
    }
    try {
      this.fileWatcher = fs.watchFile(this.configPath, { persistent: false, interval: 1000 }, (curr, prev) => {
        if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size) this.scheduleReload('fs-poll');
      });
    } catch {
      this.fileWatcher = null;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    if (this.fileWatcher) fs.unwatchFile(this.configPath);
    this.fileWatcher = null;
  }
}
