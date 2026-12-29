import type { ProviderRuntime, RouterState } from '../providers/router.js';
import { quotaToken } from '../providers/auth.js';
import { redactSecrets } from '../protocols/errors.js';
import { GatewayDatabase } from '../storage/database.js';
import { SECRET_SENTINEL } from '../config/config.js';

export interface QuotaWindow {
  id: string;
  label: string;
  kind: string;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  percent: number | null;
  unit: string;
  resetsAt: string | null;
  durationSeconds?: number | null;
  status?: string | null;
  unlimited?: boolean;
}

export interface QuotaExtra {
  label: string;
  value?: number | null;
  used?: number | null;
  limit?: number | null;
  percent?: number | null;
  unit?: string;
  text?: string;
}

export interface QuotaBalance {
  total: number;
  currency: string;
  label: string;
  resetsAt?: string | null;
}

export interface QuotaData {
  plan?: { name?: string | null; status?: string | null; renewsAt?: string | null } | null;
  balance?: QuotaBalance | null;
  windows: QuotaWindow[];
  extras?: QuotaExtra[];
}

export interface QuotaResult {
  status: 'ok' | 'partial' | 'error' | 'unsupported' | 'unconfigured';
  adapter: string | null;
  source?: string;
  experimental?: boolean;
  fetchedAt: string | null;
  durationMs: number;
  error?: string;
  stale?: boolean;
  data?: QuotaData;
}

export interface QuotaCard extends QuotaResult {
  providerId: string;
  providerName: string;
  configured: boolean;
  local: {
    window: '24h';
    requests: number;
    tokens: number;
    costUsd: number;
    pricedRequests: number;
  };
}

class UnsupportedQuota extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedQuota';
  }
}

class OptionalAdapterUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OptionalAdapterUnavailable';
  }
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}
function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}
function iso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  let ms: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) ms = value < 1e11 ? value * 1000 : value;
  else if (typeof value === 'string') {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) ms = n < 1e11 ? n * 1000 : n;
    else {
      let candidate = value.trim();
      if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(candidate)) candidate = `${candidate.replace(' ', 'T')}Z`;
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed)) ms = parsed;
    }
  }
  if (ms === null) return null;
  return new Date(ms).toISOString();
}
function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}
function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const KIND_LABELS: Record<string, { label: string; kind: string; durationSeconds?: number }> = {
  '5h': { label: '5 小时', kind: 'rolling', durationSeconds: 18000 },
  rolling: { label: '5 小时 · 滚动', kind: 'rolling', durationSeconds: 18000 },
  five_hour: { label: '5 小时', kind: 'rolling', durationSeconds: 18000 },
  weekly: { label: '每周', kind: 'weekly', durationSeconds: 604800 },
  '7d': { label: '每周', kind: 'weekly', durationSeconds: 604800 },
  seven_day: { label: '每周', kind: 'weekly', durationSeconds: 604800 },
  '7d-opus': { label: '每周 · Opus', kind: 'weekly', durationSeconds: 604800 },
  seven_day_opus: { label: '每周 · Opus', kind: 'weekly', durationSeconds: 604800 },
  seven_day_sonnet: { label: '每周 · Sonnet', kind: 'weekly', durationSeconds: 604800 },
  '7d-sonnet': { label: '每周 · Sonnet', kind: 'weekly', durationSeconds: 604800 },
  seven_day_oauth_apps: { label: '每周 · OAuth 应用', kind: 'weekly', durationSeconds: 604800 },
  monthly: { label: '每月', kind: 'monthly', durationSeconds: 2592000 },
  month: { label: '每月', kind: 'monthly', durationSeconds: 2592000 },
  '30d': { label: '每月', kind: 'monthly', durationSeconds: 2592000 },
  monthly_credits: { label: '每月 Credits', kind: 'monthly', durationSeconds: 2592000 },
  cycle: { label: '当前计费周期', kind: 'cycle' },
  mcp: { label: 'MCP 工具 · 每月', kind: 'monthly', durationSeconds: 2592000 },
  daily: { label: '今日', kind: 'daily', durationSeconds: 86400 },
};

function keyMeta(key: string): { label: string; kind: string; durationSeconds?: number } {
  return KIND_LABELS[key] ?? { label: key, kind: 'cycle' };
}

function percentWindow(key: string, percentRaw: number, resetsAt: unknown, status?: string | null): QuotaWindow {
  const meta = keyMeta(key);
  const percent = clampPercent(percentRaw);
  return {
    id: key,
    label: meta.label,
    kind: meta.kind,
    used: round(percent, 4),
    limit: 100,
    remaining: round(Math.max(0, 100 - percent), 4),
    percent: round(percent, 4),
    unit: 'percent',
    resetsAt: iso(resetsAt),
    ...(meta.durationSeconds ? { durationSeconds: meta.durationSeconds } : {}),
    ...(status ? { status } : {}),
  };
}

function quotaErrorText(status: number, text: string): string {
  let message = '';
  try {
    const raw: unknown = JSON.parse(text);
    if (isObj(raw)) {
      if (isObj(raw.error) && typeof raw.error.message === 'string') message = raw.error.message;
      else if (typeof raw.message === 'string') message = raw.message;
      else if (typeof raw.msg === 'string') message = raw.msg;
    }
  } catch {
    // Ignore non-JSON bodies entirely; they can be large HTML error pages.
  }
  return redactSecrets(message ? `HTTP ${status}: ${message}` : `HTTP ${status}`);
}

interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

async function httpJson(fetchImpl: typeof fetch, url: string, options: HttpOptions = {}): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: options.method ?? 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'ai-provider-gateway/0.1', ...(options.headers ?? {}) },
      ...(options.body ? { body: options.body } : {}),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(quotaErrorText(response.status, text));
    if (text.length > (options.maxBytes ?? 2_000_000)) throw new Error('Quota response was unexpectedly large');
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Quota endpoint returned invalid JSON');
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('Quota request timed out');
    if (error instanceof TypeError) throw new Error(`Quota request failed: ${error.message}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(auth: string | undefined, token: string | null, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  const style = auth ?? 'bearer';
  if (style === 'none') {
    // no auth header
  } else {
    if (!token) throw new UnsupportedQuota('缺少可用于查询额度的凭据');
    if (style === 'bearer') headers.Authorization = `Bearer ${token}`;
    else if (style === 'raw') headers.Authorization = token;
    else if (style === 'x-api-key') headers['x-api-key'] = token;
  }
  return { ...headers, ...(extra ?? {}) };
}

function parseOpenCode(body: unknown): QuotaData {
  const usage = isObj(body) && isObj(body.usage) ? body.usage : null;
  if (!usage) throw new Error('OpenCode usage response has no usage object');
  const map: Array<[string, string]> = [['rolling', '5h'], ['weekly', '7d'], ['monthly', '30d']];
  const windows: QuotaWindow[] = [];
  for (const [field, key] of map) {
    const entry = usage[field];
    if (!isObj(entry)) continue;
    const percent = num(entry.percent);
    if (percent === null) continue;
    windows.push(percentWindow(key, percent, entry.resetsAt ?? entry.resets_at, str(entry.status)));
  }
  if (windows.length === 0) throw new Error('OpenCode did not return any active usage windows');
  const labels: Record<string, string> = { rolling: '5 小时滚动', weekly: '每周', monthly: '每月' };
  for (const w of windows) {
    if (w.id === '5h') w.label = labels.rolling!;
    if (w.id === '7d') w.label = '每周';
    if (w.id === '30d') w.label = '每月';
  }
  return { windows };
}

async function adapterOpenCode(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const explicit = str(cfg.endpoint);
  const urls = explicit
    ? [explicit]
    : ['https://opencode.ai/inference/go/v1/usage', 'https://opencode.ai/zen/go/v1/usage'];
  let lastError: Error | null = null;
  for (const url of urls) {
    try {
      const body = await httpJson(fetchImpl, url, {
        headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) },
        timeoutMs,
      });
      return parseOpenCode(body);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (explicit) break;
    }
  }
  throw lastError ?? new Error('OpenCode usage request failed');
}

type QuotaConfigLike = NonNullable<ProviderRuntime['quotaConfig']>;

async function adapterAnthropicOAuth(runtime: ProviderRuntime, cfg: QuotaConfigLike, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const c = runtime.credentials;
  const token = c.accessToken ?? (c.apiKey?.startsWith('sk-ant-oat') ? c.apiKey : null);
  if (!token) {
    throw new UnsupportedQuota('Anthropic API Key 不能读取订阅额度；请在 credentials.access_token 配置 Claude OAuth 令牌（需具备 user:profile 权限）');
  }
  const url = str(cfg.endpoint) ?? 'https://api.anthropic.com/api/oauth/usage';
  const body = await httpJson(fetchImpl, url, {
    headers: {
      ...authHeaders(cfg.auth === 'raw' || cfg.auth === 'x-api-key' ? cfg.auth : 'bearer', token),
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.0.32',
      ...(cfg.headers ?? {}),
    },
    timeoutMs,
  });
  if (!isObj(body)) throw new Error('Anthropic usage response is not an object');
  const windows: QuotaWindow[] = [];
  for (const [field, key] of [
    ['five_hour', '5h'], ['seven_day', '7d'], ['seven_day_opus', '7d-opus'],
    ['seven_day_sonnet', '7d-sonnet'], ['seven_day_oauth_apps', 'seven_day_oauth_apps'],
  ] as const) {
    const entry = body[field];
    if (!isObj(entry)) continue;
    const utilization = num(entry.utilization);
    if (utilization === null) continue;
    // Avoid duplicate weekly windows from seven_day and seven_day_sonnet if both appear.
    if (windows.some((w) => w.id === key)) continue;
    windows.push(percentWindow(key, utilization, entry.resets_at));
  }
  const extras: QuotaExtra[] = [];
  if (isObj(body.extra_usage)) {
    const extra = body.extra_usage;
    const used = num(extra.used_credits);
    const limit = num(extra.monthly_limit);
    const percent = num(extra.utilization);
    if (eligibleExtra(extra)) {
      extras.push({
        label: extra.is_enabled === true ? '按量超额用量' : '按量超额（未启用）',
        used, limit, percent,
        unit: str(extra.currency) ?? 'credits',
      });
    }
  }
  if (windows.length === 0 && extras.length === 0) throw new Error('Anthropic OAuth usage returned no windows. Check the token scope (user:profile).');
  return { windows, ...(extras.length ? { extras } : {}) };
}

function eligibleExtra(extra: Record<string, unknown>): boolean {
  return extra.is_enabled === true || num(extra.used_credits) !== null || num(extra.monthly_limit) !== null;
}

async function adapterCodex(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://chatgpt.com/backend-api/wham/usage';
  const headers: Record<string, string> = {
    ...authHeaders(cfg.auth, token),
    'User-Agent': 'codex_cli_rs/0.0.0 (ai-provider-gateway)',
    ...(runtime.credentials.accountId ? { 'chatgpt-account-id': runtime.credentials.accountId } : {}),
    ...(cfg.headers ?? {}),
  };
  const body = await httpJson(fetchImpl, url, { headers, timeoutMs });
  if (!isObj(body)) throw new Error('Codex usage response is not an object');
  const rate = isObj(body.rate_limit) ? body.rate_limit : {};
  const windows: QuotaWindow[] = [];
  for (const [field, fallback] of [['primary_window', '5h'], ['secondary_window', '7d']] as const) {
    const entry = rate[field];
    if (!isObj(entry)) continue;
    const percent = num(entry.used_percent);
    if (percent === null) continue;
    const seconds = num(entry.limit_window_seconds);
    let key: string = fallback;
    if (seconds !== null && seconds > 0) {
      if (Math.abs(seconds - 18000) <= 60) key = '5h';
      else if (Math.abs(seconds - 604800) <= 3600) key = '7d';
      else key = seconds < 259200 ? `${Math.max(1, Math.round(seconds / 3600))}h` : `${Math.max(1, Math.round(seconds / 86400))}d`;
    }
    const window = percentWindow(key, percent, entry.reset_at);
    windows.push(window);
  }
  const credits = isObj(body.credits) ? body.credits : null;
  let balance: QuotaBalance | null = null;
  if (credits && credits.has_credits === true && credits.unlimited !== true) {
    const b = num(credits.balance);
    if (b !== null) balance = { total: b, currency: 'USD', label: 'Credits 余额' };
  }
  if (windows.length === 0 && balance === null) throw new Error('Codex usage returned no quota windows');
  const planName = str(body.plan_type);
  return {
    ...(planName ? { plan: { name: planName } } : {}),
    ...(balance ? { balance } : {}),
    windows,
  };
}

async function adapterGithubCopilot(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://api.githubcopilot.com/copilot_internal/user';
  const headers = {
    ...authHeaders(cfg.auth, token),
    'Editor-Version': 'vscode/1.100.0',
    'Editor-Plugin-Version': 'copilot-chat/0.26.0',
    'Copilot-Integration-Id': 'vscode-chat',
    'User-Agent': 'GitHubCopilotChat/0.26.0',
    ...(cfg.headers ?? {}),
  };
  const body = await httpJson(fetchImpl, url, { headers, timeoutMs });
  if (!isObj(body)) throw new Error('GitHub Copilot quota response is not an object');
  const snapshots = isObj(body.quota_snapshots) ? body.quota_snapshots : {};
  const labels: Record<string, string> = {
    premium_interactions: 'Premium requests',
    chat: 'Chat messages',
    completions: 'Code completions',
  };
  const windows: QuotaWindow[] = [];
  for (const [key, raw] of Object.entries(snapshots)) {
    if (!isObj(raw)) continue;
    if (raw.unlimited === true) {
      windows.push({
        id: key, label: labels[key] ?? key, kind: 'monthly',
        used: null, limit: null, remaining: null, percent: null, unit: 'requests',
        resetsAt: iso(body.quota_reset_date), unlimited: true,
      });
      continue;
    }
    const entitlement = num(raw.entitlement);
    const remaining = num(raw.remaining);
    if (entitlement === null || entitlement <= 0 || remaining === null) continue;
    const used = Math.max(0, entitlement - remaining);
    const percent = clampPercent((used / entitlement) * 100);
    windows.push({
      id: key,
      label: labels[key] ?? key,
      kind: 'monthly',
      used: round(used, 4),
      limit: entitlement,
      remaining: round(Math.max(0, remaining), 4),
      percent: round(percent, 4),
      unit: 'requests',
      resetsAt: iso(body.quota_reset_date),
    });
  }
  const planName = str(body.copilot_plan);
  if (windows.length === 0) throw new Error('GitHub Copilot did not return any quota snapshots; this token may not have Copilot access');
  return {
    ...(planName ? { plan: { name: planName, ...(iso(body.quota_reset_date) ? { renewsAt: iso(body.quota_reset_date) } : {}) } } : {}),
    windows,
  };
}

async function adapterOpenRouter(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const keyUrl = str(cfg.endpoint) ?? 'https://openrouter.ai/api/v1/key';
  const creditsUrl = str(cfg.credits_endpoint) ?? (str(cfg.endpoint) ? keyUrl.replace(/\/key(?:\?.*)?$/, '/credits') : 'https://openrouter.ai/api/v1/credits');
  const headers = { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) };
  const [keyRes, creditsRes] = await Promise.allSettled([
    httpJson(fetchImpl, keyUrl, { headers, timeoutMs }),
    keyUrl !== creditsUrl ? httpJson(fetchImpl, creditsUrl, { headers, timeoutMs }) : Promise.reject(new Error('skip')),
  ]);
  let data: Record<string, unknown> | null = null;
  let primaryError: string | null = null;
  if (keyRes.status === 'fulfilled' && isObj(keyRes.value) && isObj(keyRes.value.data)) data = keyRes.value.data;
  else if (keyRes.status === 'rejected') primaryError = keyRes.reason instanceof Error ? keyRes.reason.message : String(keyRes.reason);
  let creditsData: Record<string, unknown> | null = null;
  if (creditsRes.status === 'fulfilled' && isObj(creditsRes.value) && isObj(creditsRes.value.data)) creditsData = creditsRes.value.data;
  if (!data && !creditsData) throw new Error(primaryError ?? 'OpenRouter key quota request failed');
  const windows: QuotaWindow[] = [];
  let balance: QuotaBalance | null = null;
  if (data) {
    const limit = num(data.limit);
    const remaining = num(data.limit_remaining);
    if (limit !== null && limit > 0 && remaining !== null) {
      const used = Math.max(0, limit - remaining);
      const reset = str(data.limit_reset);
      const resetIso = iso(reset);
      windows.push({
        id: 'key_limit',
        label: `Key 额度${reset && !resetIso ? ` · ${reset}` : ''}`,
        kind: reset === 'daily' ? 'daily' : reset === 'weekly' ? 'weekly' : reset === 'monthly' ? 'monthly' : 'cycle',
        used: round(used, 6),
        limit,
        remaining: round(Math.max(0, remaining), 6),
        percent: round(clampPercent((used / limit) * 100), 4),
        unit: 'usd',
        resetsAt: resetIso,
      });
      if (balance === null) balance = { total: remaining, currency: 'USD', label: 'Key 剩余额度' };
    }
    for (const [field, key] of [['usage_daily', 'daily'], ['usage_weekly', 'weekly'], ['usage_monthly', 'monthly']] as const) {
      const v = num(data[field]);
      if (v === null) continue;
      const meta = keyMeta(key);
      windows.push({
        id: key, label: `${meta.label}花费`, kind: meta.kind,
        used: round(v, 6), limit: null, remaining: null, percent: null,
        unit: 'usd', resetsAt: null, ...(meta.durationSeconds ? { durationSeconds: meta.durationSeconds } : {}),
      });
    }
    if (data.is_free_tier === true) windows.push({
      id: 'tier', label: 'Free tier', kind: 'info', used: null, limit: null, remaining: null, percent: null, unit: 'info', resetsAt: null,
    });
  }
  if (balance === null && creditsData) {
    const total = num(creditsData.total_credits);
    const used = num(creditsData.total_usage);
    if (total !== null && used !== null) balance = { total: round(Math.max(0, total - used), 6), currency: 'USD', label: '账户 Credits 余额' };
  }
  if (!balance && data) {
    const used = num(data.usage);
    if (used !== null) windows.push({
      id: 'usage_total', label: 'Key 累计花费', kind: 'info', used, limit: null, remaining: null, percent: null, unit: 'usd', resetsAt: null,
    });
  }
  if (!balance && windows.length === 0) throw new Error('OpenRouter returned no balance or usage data');
  const extras: QuotaExtra[] = [];
  if (creditsData) {
    const total = num(creditsData.total_credits);
    const used = num(creditsData.total_usage);
    if (total !== null && used !== null) {
      extras.push({ label: '账户 Credits 已用 / 总额', used, limit: total, unit: 'USD' });
    }
  }
  return { ...(balance ? { balance } : {}), windows, ...(extras.length ? { extras } : {}) };
}

function parseDeepSeek(body: unknown): QuotaData {
  if (!isObj(body)) throw new Error('DeepSeek balance response is not an object');
  if (body.is_available === false) throw new Error('DeepSeek account reports insufficient balance / unavailable');
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos.filter(isObj) : [];
  const info = infos.find((x) => (num(x.total_balance) ?? 0) > 0) ?? infos.find((x) => num(x.total_balance) !== null);
  if (!info) throw new Error('DeepSeek balance response contained no balance_infos total');
  const total = num(info.total_balance);
  if (total === null) throw new Error('DeepSeek balance total is missing');
  const currency = str(info.currency) ?? 'USD';
  const extras: QuotaExtra[] = [];
  if (num(info.granted_balance) !== null) extras.push({ label: '赠金余额', value: num(info.granted_balance), unit: currency });
  if (num(info.topped_up_balance) !== null) extras.push({ label: '充值余额', value: num(info.topped_up_balance), unit: currency });
  return { balance: { total, currency, label: '账户余额' }, windows: [], ...(extras.length ? { extras } : {}) };
}

async function adapterDeepSeek(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://api.deepseek.com/user/balance';
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  return parseDeepSeek(body);
}

async function adapterMoonshot(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const cn = runtime.id === 'moonshotai-cn' || runtime.id.endsWith('-cn');
  const url = str(cfg.endpoint) ?? (cn ? 'https://api.moonshot.cn/v1/users/me/balance' : 'https://api.moonshot.ai/v1/users/me/balance');
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  if (!isObj(body) || !isObj(body.data)) throw new Error('Moonshot balance response has no data object');
  const code = num(body.code);
  if (code !== null && code !== 0) throw new Error(`Moonshot balance request returned code ${code}`);
  const data = body.data;
  const total = num(data.available_balance);
  if (total === null) throw new Error('Moonshot balance response has no available_balance');
  const currency = str(data.currency) ?? str(cfg.currency) ?? (cn ? 'CNY' : 'USD');
  const extras: QuotaExtra[] = [];
  if (num(data.cash_balance) !== null) extras.push({ label: '现金余额', value: num(data.cash_balance), unit: currency });
  if (num(data.voucher_balance) !== null) extras.push({ label: '代金券余额', value: num(data.voucher_balance), unit: currency });
  return { balance: { total, currency, label: '账户余额' }, windows: [], ...(extras.length ? { extras } : {}) };
}

function parseZaiQuota(body: unknown): QuotaData {
  if (!isObj(body)) throw new Error('GLM Coding Plan quota response is not an object');
  const code = num(body.code);
  const msg = str(body.msg) ?? str(body.message) ?? '';
  if (body.success === false || (code !== null && code !== 0 && code !== 200)) {
    if (/coding plan does not exist|no (?:active )?coding plan|当前用户不存在\s*coding plan/i.test(msg)) {
      throw new UnsupportedQuota('当前账号没有有效的 GLM Coding Plan');
    }
    throw new Error(msg || 'GLM Coding Plan quota query failed');
  }
  const data = isObj(body.data) ? body.data : {};
  const rows = Array.isArray(data.limits) ? data.limits.filter(isObj) : [];
  const best = new Map<string, QuotaWindow>();
  for (const row of rows) {
    const type = (str(row.type) ?? '').toUpperCase();
    const unit = num(row.unit);
    const number = num(row.number);
    let key: string | null = null;
    if (type === 'TOKENS_LIMIT' || type === 'CREDIT_LIMIT') {
      if (unit === 3 && number === 5) key = '5h';
      else if (unit === 6) key = '7d';
    } else if (type === 'TIME_LIMIT' && unit === 5 && number === 1) {
      key = 'mcp';
    }
    if (!key) continue;
    let percent = num(row.percentage);
    if (percent === null) {
      const limit = num(row.usage);
      const used = num(row.currentValue);
      if (limit !== null && limit > 0 && used !== null) percent = (used / limit) * 100;
    }
    if (percent === null) continue;
    const clamped = clampPercent(percent);
    const existing = best.get(key);
    if (!existing || clamped > (existing.percent ?? 0)) {
      const w = percentWindow(key, clamped, row.nextResetTime);
      w.id = key;
      best.set(key, w);
    }
  }
  const order = ['5h', '7d', 'mcp'];
  const windows = order.map((key) => best.get(key)).filter((w): w is QuotaWindow => !!w);
  if (windows.length === 0) throw new Error('GLM Coding Plan returned no recognized quota windows');
  const level = str(data.level);
  const planName = str(data.planName) ?? (level ? `GLM Coding ${level.charAt(0).toUpperCase()}${level.slice(1).toLowerCase()}` : null);
  return { ...(planName ? { plan: { name: planName } } : {}), windows };
}

async function adapterZaiCoding(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const cn = runtime.id === 'zhipuai-coding-plan' || runtime.id === 'zai-coding-cn';
  const url = str(cfg.endpoint) ?? (cn ? 'https://open.bigmodel.cn/api/monitor/usage/quota/limit' : 'https://api.z.ai/api/monitor/usage/quota/limit');
  const headers = { ...authHeaders(cfg.auth ?? 'raw', token), ...(cfg.headers ?? {}) };
  const body = await httpJson(fetchImpl, url, { headers, timeoutMs });
  return parseZaiQuota(body);
}

async function adapterZaiBalance(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const cn = runtime.id === 'zhipuai';
  const url = str(cfg.endpoint) ?? (cn ? 'https://open.bigmodel.cn/api/biz/account/query-customer-account-report' : 'https://api.z.ai/api/biz/account/query-customer-account-report');
  const headers = { ...authHeaders(cfg.auth ?? (cn ? 'raw' : 'bearer'), token), ...(cfg.headers ?? {}) };
  const body = await httpJson(fetchImpl, url, { headers, timeoutMs });
  if (!isObj(body) || body.success === false || !isObj(body.data)) throw new Error('Z.ai balance query failed');
  const total = num(body.data.availableBalance) ?? num(body.data.balance);
  if (total === null) throw new Error('Z.ai balance response has no available amount');
  return { balance: { total, currency: str(body.data.currency) ?? 'CNY', label: '账户余额' }, windows: [] };
}

function usedPercentOf(entry: Record<string, unknown>): number | null {
  const explicit = num(entry.usedPercent ?? entry.used_percent ?? entry.percent);
  if (explicit !== null) return explicit;
  const ratio = num(entry.used_ratio ?? entry.usedRatio);
  if (ratio !== null) return ratio * 100;
  const limit = num(entry.limit ?? entry.total);
  if (limit === null || limit <= 0) return null;
  const used = num(entry.used);
  if (used !== null) return (used / limit) * 100;
  const remaining = num(entry.remaining ?? entry.remains ?? entry.left);
  if (remaining !== null) return ((limit - remaining) / limit) * 100;
  return null;
}

function windowKeyOfDuration(window: Record<string, unknown>): string {
  const duration = num(window.duration);
  if (duration === null) return 'cycle';
  const unit = String(window.timeUnit ?? window.time_unit ?? '').toUpperCase().replace(/^TIME_UNIT_/, '');
  const perUnit: Record<string, number> = { SECOND: 1 / 60, MINUTE: 1, HOUR: 60, DAY: 1440 };
  const minutes = duration * (perUnit[unit] ?? NaN);
  if (!Number.isFinite(minutes)) return 'cycle';
  if (minutes <= 5 * 60) return '5h';
  if (minutes <= 8 * 1440) return '7d';
  return 'cycle';
}

function parseKimiUsage(body: unknown): QuotaData {
  if (!isObj(body)) throw new Error('Kimi usage response is not an object');
  const usage = isObj(body.usage) ? body.usage : null;
  const usages = isObj(body.usages) ? body.usages : null;
  if (!usage && !usages) throw new Error('Kimi usage response has no usage/usages object');
  const best = new Map<string, QuotaWindow>();
  const push = (key: string, percent: number | null, reset: unknown): void => {
    if (percent === null) return;
    const clamped = clampPercent(percent);
    const previous = best.get(key);
    if (!previous || clamped > (previous.percent ?? 0)) best.set(key, percentWindow(key, clamped, reset));
  };
  if (usage) {
    push('7d', usedPercentOf(usage), usage.resetTime ?? usage.reset_time ?? usage.resetsAt);
    if (Array.isArray(usage.limits)) {
      for (const raw of usage.limits) {
        if (!isObj(raw)) continue;
        const window = isObj(raw.window) ? raw.window : raw;
        const detail = isObj(raw.detail) ? raw.detail : raw;
        push(windowKeyOfDuration(window), usedPercentOf(detail), detail.resetTime ?? detail.reset_time ?? detail.resetsAt);
      }
    }
  }
  if (usages) {
    for (const [field, key] of [['limit_5h', '5h'], ['limit_month_total', '30d'], ['limit_month_code', '30d']] as const) {
      const entry = usages[field];
      if (!isObj(entry)) continue;
      push(key, usedPercentOf(entry), entry.reset_time ?? entry.resetTime);
    }
  }
  if (best.size === 0) throw new Error('Kimi usage response contained no usable windows');
  const order = ['5h', '7d', '30d', 'cycle'];
  const windows = order.map((key) => best.get(key)).filter((w): w is QuotaWindow => !!w);
  windows[0] = { ...windows[0]! };
  if (windows[0]?.id === '7d' && !windows.some((w) => w.id === '5h')) windows[0].label = '每周';
  return { windows };
}

async function adapterKimi(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const cn = runtime.id === 'kimi-code-plan-cn';
  let url = str(cfg.endpoint);
  if (!url) {
    const base = runtime.catalogProvider?.defaultBaseUrls.openai ?? runtime.catalogProvider?.defaultBaseUrls.anthropic ?? runtime.catalogProvider?.apiHint;
    url = base ? `${base.replace(/\/+$/, '')}/usages` : (cn ? 'https://api.kimi.com/coding/v1/usages' : 'https://api.kimi.ai/coding/v1/usages');
  }
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  return parseKimiUsage(body);
}

function parseMiniMax(body: unknown): QuotaData {
  if (!isObj(body)) throw new Error('MiniMax usage response is not an object');
  if (isObj(body.base_resp) && num(body.base_resp.status_code) !== null && num(body.base_resp.status_code) !== 0) {
    throw new Error(`MiniMax returned status ${String(body.base_resp.status_code)}${str(body.base_resp.status_msg) ? `: ${str(body.base_resp.status_msg)}` : ''}`);
  }
  const rows = Array.isArray(body.model_remains) ? body.model_remains.filter(isObj) : [];
  if (rows.length === 0) throw new Error('MiniMax response has no model_remains rows');
  const best = new Map<string, QuotaWindow>();
  for (const row of rows) {
    const intervalRemaining = num(row.current_interval_remaining_percent);
    let intervalUsed: number | null = intervalRemaining === null ? null : 100 - intervalRemaining;
    if (intervalUsed === null) {
      const total = num(row.current_interval_total_count);
      const remaining = num(row.current_interval_remaining_count ?? row.current_interval_remains_count);
      if (total !== null && total > 0 && remaining !== null) intervalUsed = ((total - remaining) / total) * 100;
    }
    if (intervalUsed !== null) {
      const w = percentWindow('cycle', clampPercent(intervalUsed), row.end_time ?? row.remains_time);
      w.label = '当前计费周期';
      if (!best.has('cycle') || (best.get('cycle')!.percent ?? 0) < w.percent!) best.set('cycle', w);
    }
    const weeklyRemaining = num(row.current_weekly_remaining_percent);
    let weeklyUsed: number | null = weeklyRemaining === null ? null : 100 - weeklyRemaining;
    if (weeklyUsed === null) {
      const total = num(row.current_weekly_total_count);
      const remaining = num(row.current_weekly_remaining_count);
      if (total !== null && total > 0 && remaining !== null) weeklyUsed = ((total - remaining) / total) * 100;
    }
    if (weeklyUsed !== null) {
      const w = percentWindow('7d', clampPercent(weeklyUsed), row.weekly_end_time);
      if (!best.has('7d') || (best.get('7d')!.percent ?? 0) < w.percent!) best.set('7d', w);
    }
  }
  const windows = ['cycle', '7d'].map((k) => best.get(k)).filter((w): w is QuotaWindow => !!w);
  if (windows.length === 0) throw new Error('MiniMax usage response contained no usable windows');
  return { windows };
}

async function adapterMiniMax(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const cn = runtime.id === 'minimax-cn' || runtime.id === 'minimax-cn-coding-plan' || runtime.id.endsWith('-cn');
  const url = str(cfg.endpoint) ?? (cn ? 'https://api.minimaxi.com/v1/token_plan/remains' : 'https://www.minimax.io/v1/token_plan/remains');
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  return parseMiniMax(body);
}

async function adapterXiaomiTokenPlan(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const baseHint = runtime.catalogProvider?.apiHint ?? runtime.catalogProvider?.defaultBaseUrls.openai;
  const fromHint = baseHint ? `${baseHint.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/platform/token_plan` : null;
  const fallback = runtime.id.includes('-ams')
    ? 'https://token-plan-ams.xiaomimimo.com/v1/platform/token_plan'
    : runtime.id.includes('-sgp')
      ? 'https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan'
      : 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan';
  const url = str(cfg.endpoint) ?? fromHint ?? fallback;
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  if (!isObj(body) || body.object !== 'token_plan' || !isObj(body.quota)) {
    throw new Error('Xiaomi token plan response did not contain a token_plan quota');
  }
  const total = num(body.quota.total_credits);
  const used = num(body.quota.used_credits);
  if (total === null || total <= 0 || used === null) throw new Error('Xiaomi token plan response has no usable quota credits');
  const percent = clampPercent((used / total) * 100);
  const plan = str(body.plan_code);
  return {
    ...(plan ? { plan: { name: plan } } : {}),
    windows: [{
      id: 'cycle', label: '当前计费周期', kind: 'cycle',
      used, limit: total, remaining: Math.max(0, total - used), percent: round(percent, 4),
      unit: 'credits', resetsAt: iso(body.period && isObj(body.period) ? body.period.end_at : null),
    }],
  };
}

function unwrapMaybe<T>(value: unknown): T | null {
  if (!isObj(value)) return null;
  const data = value.data;
  if (isObj(data)) {
    // Some alpha routes wrap the actual payload in { data: { data: ... } }.
    return value as T;
  }
  return value as T;
}

function parseCommandCodeCredits(body: unknown): { balance?: QuotaBalance; windows: QuotaWindow[]; planId?: string | null; monthlyCredits: number | null; extras: QuotaExtra[] } {
  const root = unwrapMaybe<Record<string, unknown>>(body);
  if (!root) throw new Error('Command Code credits response is not an object');
  const outer = isObj(root.data) ? root.data : root;
  const creditBody = isObj(outer.credits) ? outer.credits : outer;
  const windowLimits = outer.windowLimits ?? creditBody.windowLimits;
  const windows: QuotaWindow[] = [];
  const pushWindow = (keyRaw: string, value: unknown): void => {
    if (!isObj(value)) return;
    const cap = num(value.cap ?? value.limit);
    if (cap === null || cap <= 0) return;
    const used = num(value.used ?? value.spent) ?? 0;
    const meta = keyMeta(keyRaw === 'fiveHour' ? '5h' : keyRaw === 'weekly' ? 'weekly' : keyRaw === 'monthly' ? 'monthly' : keyRaw);
    const percent = clampPercent((used / cap) * 100);
    windows.push({
      id: meta.kind === 'rolling' ? '5h' : meta.kind === 'weekly' ? '7d' : meta.kind === 'monthly' ? '30d' : keyRaw,
      label: meta.label,
      kind: meta.kind,
      used: round(used, 6),
      limit: round(cap, 6),
      remaining: round(Math.max(0, cap - used), 6),
      percent: round(percent, 4),
      unit: 'credits',
      resetsAt: iso(value.resetAt ?? value.reset ?? value.reset_at ?? value.resetsAt),
      ...(typeof value.exceeded === 'boolean' && value.exceeded ? { status: 'exceeded' } : {}),
    });
  };
  if (Array.isArray(windowLimits)) {
    for (const item of windowLimits) {
      if (!isObj(item)) continue;
      pushWindow(str(item.window) ?? str(item.name) ?? str(item.scope) ?? 'window', item);
    }
  } else if (isObj(windowLimits)) {
    for (const [key, value] of Object.entries(windowLimits)) {
      if (key === 'limited' || key === 'exceeded' || key === 'window') continue;
      pushWindow(key, value);
    }
  }
  const monthlyCredits = num(creditBody.monthlyCredits);
  const monthly = monthlyCredits ?? 0;
  const purchased = num(creditBody.purchasedCredits) ?? 0;
  const free = num(creditBody.freeCredits) ?? 0;
  const extras: QuotaExtra[] = [];
  if (num(creditBody.monthlyCredits) !== null) extras.push({ label: '套餐剩余 Credits', value: monthly, unit: 'USD' });
  if (num(creditBody.purchasedCredits) !== null) extras.push({ label: '充值剩余 Credits', value: purchased, unit: 'USD' });
  if (num(creditBody.freeCredits) !== null) extras.push({ label: '赠送剩余 Credits', value: free, unit: 'USD' });
  let balance: QuotaBalance | undefined;
  if (num(creditBody.monthlyCredits) !== null || num(creditBody.purchasedCredits) !== null || num(creditBody.freeCredits) !== null) {
    balance = { total: round(monthly + purchased + free, 6), currency: 'USD', label: '剩余 Credits' };
  }
  return {
    ...(balance ? { balance } : {}),
    windows,
    planId: str(creditBody.planId) ?? str(outer.planId),
    monthlyCredits,
    extras,
  };
}

function parseCommandCodeSubscription(body: unknown): { plan?: QuotaData['plan']; periodEnd: string | null; planId: string | null } {
  const root = unwrapMaybe<Record<string, unknown>>(body);
  if (!root) return { periodEnd: null, planId: null };
  let payload = isObj(root.data) ? root.data : root;
  if (isObj(payload.data)) payload = payload.data;
  type Plan = NonNullable<QuotaData['plan']>;
  const planId = str(payload.planId) ?? str(payload.plan) ?? null;
  if (!planId && !str(payload.status)) return { periodEnd: null, planId };
  const name = planId
    ? planId.replace(/^individual-/, '').replace(/^teams-/, 'Teams ').split(/[-_]/).filter(Boolean).map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join(' ')
    : null;
  const plan: Plan = {
    ...(name ? { name } : {}),
    ...(str(payload.status) ? { status: str(payload.status) } : {}),
    ...(iso(payload.currentPeriodEnd ?? payload.periodEnd) ? { renewsAt: iso(payload.currentPeriodEnd ?? payload.periodEnd) } : {}),
  };
  return { plan, periodEnd: iso(payload.currentPeriodEnd ?? payload.periodEnd), planId };
}

// Command Code's credits endpoint reports monthlyCredits (what remains) but not
// the monthly allowance. These published plan allowances are validated against
// the live 5-hour and weekly caps, so a changed or unrecognised plan never
// produces a fabricated monthly percentage.
const COMMAND_CODE_PLAN_ALLOWANCES: Record<string, Array<{ monthly: number; fiveHour: number; weekly: number }>> = {
  'individual-go': [{ monthly: 10, fiveHour: 3, weekly: 6 }],
  'individual-goat': [{ monthly: 70, fiveHour: 14, weekly: 35 }, { monthly: 100, fiveHour: 20, weekly: 50 }],
  'individual-pro': [{ monthly: 30, fiveHour: 6, weekly: 15 }, { monthly: 80, fiveHour: 16, weekly: 40 }, { monthly: 110, fiveHour: 22, weekly: 55 }],
  'individual-pro-v1': [{ monthly: 80, fiveHour: 16, weekly: 40 }, { monthly: 110, fiveHour: 22, weekly: 55 }],
  'individual-max': [{ monthly: 150, fiveHour: 45, weekly: 90 }],
  'individual-ultra': [{ monthly: 300, fiveHour: 90, weekly: 180 }],
};

function commandCodeMonthlyWindow(planId: string | null, monthlyRemaining: number | null, windows: QuotaWindow[], resetsAt: string | null): QuotaWindow | null {
  if (!planId || monthlyRemaining === null) return null;
  const allowances = COMMAND_CODE_PLAN_ALLOWANCES[planId.toLowerCase()];
  if (!allowances) return null;
  const fiveHourCap = windows.find((w) => w.id === '5h')?.limit;
  const weeklyCap = windows.find((w) => w.id === '7d')?.limit;
  if (fiveHourCap === null || fiveHourCap === undefined || weeklyCap === null || weeklyCap === undefined) return null;
  for (const allowance of allowances) {
    if (Math.abs(fiveHourCap - allowance.fiveHour) > 0.01 || Math.abs(weeklyCap - allowance.weekly) > 0.01) continue;
    if (monthlyRemaining > allowance.monthly + 0.01) continue;
    const remaining = Math.max(0, monthlyRemaining);
    const used = Math.max(0, Math.min(allowance.monthly, allowance.monthly - remaining));
    return {
      id: '30d',
      label: '每月',
      kind: 'monthly',
      used: round(used, 6),
      limit: allowance.monthly,
      remaining: round(remaining, 6),
      percent: round(clampPercent((used / allowance.monthly) * 100), 4),
      unit: 'credits',
      resetsAt,
      durationSeconds: 2_592_000,
    };
  }
  return null;
}

async function adapterCommandCode(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  let origin = 'https://api.commandcode.ai';
  try {
    if (runtime.baseUrl) origin = new URL(runtime.baseUrl).origin;
  } catch {
    // fall through to default
  }
  const creditsUrl = str(cfg.endpoint) ?? `${origin}/alpha/billing/credits`;
  const subscriptionsUrl = str(cfg.subscriptions_endpoint)
    ?? (str(cfg.endpoint) ? creditsUrl.replace(/\/credits(?:\?.*)?$/, '/subscriptions') : `${origin}/alpha/billing/subscriptions`);
  const headers = {
    ...authHeaders(cfg.auth, token),
    'x-command-code-version': '1.0.0',
    'x-cli-environment': 'production',
    ...(cfg.headers ?? {}),
  };
  const [creditsRes, subscriptionRes] = await Promise.allSettled([
    httpJson(fetchImpl, creditsUrl, { headers, timeoutMs }),
    httpJson(fetchImpl, subscriptionsUrl, { headers, timeoutMs }),
  ]);
  if (creditsRes.status === 'rejected') {
    const reason = creditsRes.reason instanceof Error ? creditsRes.reason.message : String(creditsRes.reason);
    throw new Error(`Command Code 非公开额度接口失败：${reason}`);
  }
  const parsed = parseCommandCodeCredits(creditsRes.value);
  const subscription = subscriptionRes.status === 'fulfilled'
    ? parseCommandCodeSubscription(subscriptionRes.value)
    : { periodEnd: null, planId: null };
  if (parsed.balance && subscription.periodEnd) parsed.balance.resetsAt = subscription.periodEnd;
  const monthlyWindow = commandCodeMonthlyWindow(subscription.planId ?? parsed.planId ?? null, parsed.monthlyCredits, parsed.windows, subscription.periodEnd);
  if (monthlyWindow) parsed.windows.push(monthlyWindow);
  if (!parsed.balance && parsed.windows.length === 0) throw new Error('Command Code credits response contained no balance or window limits');
  return {
    ...(subscription.plan ? { plan: subscription.plan } : parsed.planId ? { plan: { name: parsed.planId } } : {}),
    ...(parsed.balance ? { balance: parsed.balance } : {}),
    windows: parsed.windows,
    ...(parsed.extras.length ? { extras: parsed.extras } : {}),
  };
}

function presetExtras(root: Record<string, unknown> | null, fields: Array<[string, string]>, unit: string, factor = 1): QuotaExtra[] {
  const extras: QuotaExtra[] = [];
  for (const [label, field] of fields) {
    const raw = num(root?.[field]);
    if (raw === null) continue;
    extras.push({ label, value: factor === 1 ? raw : round(raw * factor, 8), unit });
  }
  return extras;
}

async function adapterStepFun(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const global = runtime.id === 'stepfun-ai' || (runtime.baseUrl ?? '').toLowerCase().includes('api.stepfun.ai');
  const url = str(cfg.endpoint) ?? (global ? 'https://api.stepfun.ai/v1/accounts' : 'https://api.stepfun.com/v1/accounts');
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  const root = isObj(body) ? body : null;
  const total = num(root?.balance);
  if (total === null) throw new Error('StepFun /v1/accounts 响应中没有 balance 余额字段');
  const currency = global ? 'USD' : 'CNY';
  const extras = presetExtras(root, [['现金余额', 'total_cash_balance'], ['代金券余额', 'total_voucher_balance']], currency);
  return { balance: { total, currency, label: '账户余额' }, windows: [], ...(extras.length ? { extras } : {}) };
}

async function adapterNovita(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://api.novita.ai/openapi/v1/billing/balance/detail';
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  const root = isObj(body) ? body : null;
  const raw = num(root?.availableBalance);
  if (raw === null) throw new Error('Novita 余额响应中没有 availableBalance 字段');
  const factor = 1 / 10_000;
  const extras = presetExtras(root, [['现金余额', 'cashBalance'], ['信用额度', 'creditLimit'], ['待结算金额', 'pendingCharges'], ['未结账单', 'outstandingInvoices']], 'USD', factor);
  return {
    balance: { total: round(raw * factor, 8), currency: 'USD', label: '可用余额' },
    windows: [],
    ...(extras.length ? { extras } : {}),
  };
}

async function adapterPpio(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://api.ppio.com/openapi/v1/billing/balance/detail';
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  const root = isObj(body) ? body : null;
  const raw = num(root?.availableBalance);
  if (raw === null) throw new Error('PPIO 余额响应中没有 availableBalance 字段');
  const factor = 1 / 10_000;
  const extras = presetExtras(root, [['现金余额', 'cashBalance'], ['信用额度', 'creditLimit'], ['待结算金额', 'pendingCharges']], 'CNY', factor);
  return {
    balance: { total: round(raw * factor, 8), currency: 'CNY', label: '可用余额' },
    windows: [],
    ...(extras.length ? { extras } : {}),
  };
}

async function adapterXiaomiMimo(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://api.xiaomimimo.com/v1/platform/balance';
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  const infos = isObj(body) && Array.isArray(body.balance_infos) ? body.balance_infos : [];
  const info = infos.find((entry): entry is Record<string, unknown> => isObj(entry));
  const totalRaw = num(info?.total_available);
  if (!info || totalRaw === null) throw new Error('小米 MiMo 余额响应中没有 balance_infos[].total_available 字段');
  const frozen = num(info.frozen_balance) ?? 0;
  const currency = str(info.currency) ?? 'CNY';
  const extras: QuotaExtra[] = [];
  for (const [label, field] of [['现金余额', 'cash_balance'], ['赠送余额', 'gift_balance'], ['冻结金额', 'frozen_balance'], ['信用额度', 'credit_limit']] as Array<[string, string]>) {
    const value = num(info[field]);
    if (value !== null) extras.push({ label, value, unit: currency });
  }
  return {
    balance: { total: round(totalRaw - frozen, 8), currency, label: '可用余额' },
    windows: [],
    ...(extras.length ? { extras } : {}),
  };
}

async function adapterDeepInfra(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://api.deepinfra.com/v1/me?checklist=true';
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  const checklist = isObj(body) && isObj(body.checklist) ? body.checklist : null;
  const stripeBalance = num(checklist?.stripe_balance);
  if (stripeBalance === null) {
    throw new Error('DeepInfra /v1/me 响应中没有 checklist.stripe_balance；请确认该 Key 具有 account:read 权限');
  }
  // DeepInfra documents the sign as inverted: negative means funds ready to spend.
  const available = Object.is(-stripeBalance, -0) ? 0 : -stripeBalance;
  const extras = presetExtras(checklist, [['逾期账单', 'overdue_invoices']], 'USD');
  return { balance: { total: round(available, 8), currency: 'USD', label: '可用余额' }, windows: [], ...(extras.length ? { extras } : {}) };
}

async function adapterModelScope(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const global = runtime.id.endsWith('-global')
    || (runtime.baseUrl ?? '').toLowerCase().includes('modelscope.ai')
    || (runtime.catalogProvider?.defaultBaseUrls.openai ?? '').toLowerCase().includes('modelscope.ai');
  const url = str(cfg.endpoint) ?? (global ? 'https://modelscope.ai/openapi/v1/magicubes/balance' : 'https://modelscope.cn/openapi/v1/magicubes/balance');
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  const data = isObj(body) && isObj(body.data) ? body.data : null;
  const available = num(data?.available_balance);
  if (available === null) throw new Error('ModelScope 余额响应中没有 data.available_balance 字段');
  const unit = global ? 'Magicubes' : '魔粒';
  const extras = presetExtras(data, [['总余额（含冻结）', 'total_balance'], ['冻结金额', 'frozen_amount']], unit);
  return { balance: { total: available, currency: unit, label: `可用${unit}` }, windows: [], ...(extras.length ? { extras } : {}) };
}

async function adapterVercelGateway(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://ai-gateway.vercel.sh/v1/credits';
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  const balance = isObj(body) ? num(body.balance) : null;
  if (balance === null) throw new Error('Vercel AI Gateway /v1/credits 响应中没有 balance 字段');
  return { balance: { total: balance, currency: 'USD', label: '剩余 Credits' }, windows: [] };
}

async function adapterAiHubMix(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number): Promise<QuotaData> {
  const url = str(cfg.endpoint) ?? 'https://aihubmix.com/dashboard/billing/remain';
  const body = await httpJson(fetchImpl, url, { headers: { ...authHeaders(cfg.auth, token), ...(cfg.headers ?? {}) }, timeoutMs });
  const remaining = isObj(body) ? num(body.total_usage) : null;
  if (remaining === null) throw new Error('AIHubMix 余额响应中没有 total_usage（Key 剩余额度）字段');
  if (remaining < 0 || remaining >= 100_000_000) {
    throw new Error('AIHubMix 该 Key 未设置额度上限，无法从 Key 查询账户余额；请在 AIHubMix 控制台给此 Key 设置限额，或改用自定义查询配置其他接口。');
  }
  return { balance: { total: remaining, currency: 'USD', label: 'Key 剩余额度' }, windows: [] };
}

function getPath(root: unknown, path: string): unknown {
  const tokens = path.replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let current: unknown = root;
  for (const token of tokens) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(token);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
    } else if (isObj(current)) {
      current = current[token];
    } else return undefined;
  }
  return current;
}

function genericAuthRequest(url: string, cfg: QuotaConfigLike, token: string | null): { url: string; headers: Record<string, string> } {
  const style = (str(cfg.auth) ?? 'bearer').toLowerCase();
  const headers: Record<string, string> = {};
  if (style === 'none') return { url, headers };
  const credential = str(cfg.api_key) ?? token;
  if (!credential) {
    throw new UnsupportedQuota('缺少额度查询凭据：请在自定义查询中填写独立凭据，或先配置服务商 API Key；无鉴权接口请把认证方式设为「无鉴权」。');
  }
  const prefix = str(cfg.auth_prefix);
  if (style === 'bearer') {
    headers.Authorization = `${prefix ?? 'Bearer'} ${credential}`;
  } else if (style === 'raw') {
    headers.Authorization = credential;
  } else if (style === 'x-api-key') {
    headers['x-api-key'] = prefix ? `${prefix} ${credential}` : credential;
  } else if (style === 'header') {
    headers[str(cfg.auth_header) ?? 'X-API-Key'] = prefix ? `${prefix} ${credential}` : credential;
  } else if (style === 'query') {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('额度查询地址不是合法的 URL，应以 http:// 或 https:// 开头');
    }
    parsed.searchParams.set(str(cfg.auth_query) ?? 'key', credential);
    url = parsed.toString();
  } else {
    throw new Error(`不支持的认证方式 "${style}"；可用 bearer、x-api-key、raw、header、query、none`);
  }
  return { url, headers };
}

async function adapterGeneric(runtime: ProviderRuntime, cfg: QuotaConfigLike, token: string | null, fetchImpl: typeof fetch, timeoutMs: number, captureRaw?: (body: unknown) => void): Promise<QuotaData> {
  const url = str(cfg.endpoint);
  if (!url) throw new Error('generic 额度适配器需要在 quota.endpoint 配置 JSON 接口地址');
  const method = (str(cfg.method) ?? 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new Error(`不支持的请求方式 "${method}"；请使用 GET、POST、PUT、PATCH 或 DELETE`);
  }
  const auth = genericAuthRequest(url, cfg, token);
  const headers: Record<string, string> = { ...auth.headers, ...(cfg.headers ?? {}) };
  let requestBody: string | undefined;
  if (cfg.body !== undefined && cfg.body !== null && cfg.body !== '') {
    if (method === 'GET' || method === 'DELETE') throw new Error(`${method} 请求不能携带请求体；请把请求方式改为 POST 或 PUT`);
    requestBody = typeof cfg.body === 'string' ? cfg.body : JSON.stringify(cfg.body);
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = str(cfg.content_type) ?? 'application/json';
    }
  }
  const body: unknown = await httpJson(fetchImpl, auth.url, {
    method,
    headers,
    ...(requestBody !== undefined ? { body: requestBody } : {}),
    timeoutMs,
  });
  captureRaw?.(body);
  const factor = num(cfg.scale) ?? 1;
  const scaled = (value: number): number => (factor === 1 ? value : round(value * factor, 8));
  const windows: QuotaWindow[] = [];
  for (const raw of cfg.windows ?? []) {
    if (!isObj(raw)) continue;
    const id = str(raw.id);
    const label = str(raw.label);
    const path = str(raw.path);
    if (!id || !path) continue;
    const rawValue = getPath(body, path);
    let value = num(rawValue);
    if (value === null) continue; // Do not invent a zero when an optional window is absent.
    const unit = str(raw.unit) ?? (num(raw.limit) !== undefined || str(raw.limit_path) ? 'count' : 'percent');
    if (unit !== 'percent') value = scaled(value);
    const meta = keyMeta(str(raw.kind) ?? id);
    let limit: number | null = null;
    if (raw.limit !== undefined) limit = num(raw.limit);
    if (limit === null && str(raw.limit_path)) limit = num(getPath(body, str(raw.limit_path)!));
    if (limit !== null && unit !== 'percent') limit = scaled(limit);
    if (limit === null && unit === 'percent') limit = 100;
    const percent = unit === 'percent' && limit === 100 && !str(raw.limit_path) && raw.limit === undefined
      ? clampPercent(value)
      : (limit !== null && limit > 0 ? clampPercent((value / limit) * 100) : null);
    const durationSeconds = num(raw.duration_seconds) ?? meta.durationSeconds ?? null;
    const kind = durationSeconds === 18000 ? 'rolling'
      : durationSeconds === 604800 ? 'weekly'
        : durationSeconds === 2592000 ? 'monthly'
          : durationSeconds === 86400 ? 'daily' : (str(raw.kind) ?? meta.kind);
    windows.push({
      id,
      label: label ?? meta.label,
      kind,
      used: value,
      limit,
      remaining: limit !== null ? Math.max(0, limit - value) : null,
      percent: percent === null ? null : round(percent, 4),
      unit,
      resetsAt: str(raw.reset_path) ? iso(getPath(body, str(raw.reset_path)!)) : null,
      ...(durationSeconds ? { durationSeconds } : {}),
    });
  }
  let balance: QuotaBalance | null = null;
  if (cfg.balance && typeof cfg.balance.path === 'string') {
    let total = num(getPath(body, cfg.balance.path));
    if (total !== null) {
      total = scaled(total);
      const currency = (cfg.balance.currency_path ? str(getPath(body, cfg.balance.currency_path)) : null)
        ?? str(cfg.balance.currency) ?? str(cfg.currency) ?? 'USD';
      balance = { total, currency, label: str(cfg.balance.label) ?? '余额' };
    }
  }
  const extras: QuotaExtra[] = [];
  if (cfg.balance && isObj(cfg.balance.breakdown)) {
    for (const [label, path] of Object.entries(cfg.balance.breakdown)) {
      let v = num(getPath(body, String(path)));
      if (v !== null) v = scaled(v);
      if (v !== null) extras.push({ label, value: v, unit: balance?.currency ?? str(cfg.currency) ?? 'USD' });
    }
  }
  const planRaw = str(cfg.plan_path) ? getPath(body, str(cfg.plan_path)!) : undefined;
  const plan = str(planRaw) ?? (num(planRaw) !== null ? String(num(planRaw)) : null);
  if (!balance && windows.length === 0) throw new Error('generic 额度映射没有从响应中取到任何数值，请检查 path / limit_path 配置');
  return { ...(plan ? { plan: { name: plan } } : {}), ...(balance ? { balance } : {}), windows, ...(extras.length ? { extras } : {}) };
}

function autoAdapter(providerId: string): string | null {
  const map: Record<string, string> = {
    'openai-codex': 'openai-codex',
    'openai-chatgpt': 'openai-codex',
    anthropic: 'anthropic-oauth',
    'github-copilot': 'github-copilot',
    opencode: 'opencode',
    'opencode-go': 'opencode',
    commandcode: 'commandcode',
    openrouter: 'openrouter',
    deepseek: 'deepseek',
    moonshotai: 'moonshot',
    'moonshotai-cn': 'moonshot',
    'zai-coding-plan': 'zai-coding',
    'zhipuai-coding-plan': 'zai-coding',
    'zai-coding': 'zai-coding',
    'zai-coding-cn': 'zai-coding',
    zai: 'zai-balance',
    zhipuai: 'zai-balance',
    'kimi-code-plan-global': 'kimi-coding',
    'kimi-code-plan-cn': 'kimi-coding',
    minimax: 'minimax',
    'minimax-cn': 'minimax',
    'minimax-coding-plan': 'minimax',
    'minimax-cn-coding-plan': 'minimax',
    'stepfun': 'stepfun',
    'stepfun-ai': 'stepfun',
    'novita-ai': 'novita',
    novita: 'novita',
    ppio: 'ppio',
    ppinfra: 'ppio',
    xiaomi: 'xiaomi-mimo',
    modelscope: 'modelscope',
    vercel: 'vercel-ai-gateway',
    aihubmix: 'aihubmix',
    deepinfra: 'deepinfra',
  };
  if (providerId.startsWith('xiaomi-token-plan')) return 'xiaomi-token-plan';
  return map[providerId] ?? null;
}

function normalizeAdapterName(value: string | undefined): string | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (!v || v === 'auto') return null;
  const aliases: Record<string, string> = {
    'anthropic-oauth': 'anthropic-oauth', claude: 'anthropic-oauth', anthropic: 'anthropic-oauth',
    'openai-codex': 'openai-codex', codex: 'openai-codex', chatgpt: 'openai-codex',
    'github-copilot': 'github-copilot', copilot: 'github-copilot',
    opencode: 'opencode', 'opencode-go': 'opencode',
    commandcode: 'commandcode', 'command-code': 'commandcode', 'commandcode-alpha': 'commandcode',
    openrouter: 'openrouter', deepseek: 'deepseek', moonshot: 'moonshot',
    'zai-coding': 'zai-coding', 'glm-coding': 'zai-coding', 'zai-balance': 'zai-balance',
    kimi: 'kimi-coding', 'kimi-coding': 'kimi-coding', minimax: 'minimax',
    'xiaomi-token-plan': 'xiaomi-token-plan', xiaomi: 'xiaomi-token-plan',
    'xiaomi-mimo': 'xiaomi-mimo', 'xiaomi-balance': 'xiaomi-mimo', mimo: 'xiaomi-mimo',
    stepfun: 'stepfun', 'stepfun-ai': 'stepfun',
    novita: 'novita', 'novita-ai': 'novita',
    ppio: 'ppio', ppinfra: 'ppio',
    modelscope: 'modelscope', 'model-scope': 'modelscope',
    vercel: 'vercel-ai-gateway', 'vercel-ai-gateway': 'vercel-ai-gateway', 'ai-gateway': 'vercel-ai-gateway',
    aihubmix: 'aihubmix', deepinfra: 'deepinfra',
    generic: 'generic', 'generic-http': 'generic', custom: 'generic',
    none: 'none', disabled: 'none', unsupported: 'none',
  };
  return aliases[v] ?? v;
}

const ADAPTER_INFO: Record<string, { source: string; experimental?: boolean; needsToken: boolean }> = {
  'anthropic-oauth': { source: 'Anthropic OAuth usage API', needsToken: true },
  'openai-codex': { source: 'ChatGPT / Codex usage endpoint', needsToken: true },
  'github-copilot': { source: 'GitHub Copilot internal user quota', experimental: true, needsToken: true },
  opencode: { source: 'OpenCode usage endpoint', needsToken: true },
  commandcode: { source: 'Command Code 非公开 /alpha 只读接口（可能随官方 CLI 更新而变化）', experimental: true, needsToken: true },
  openrouter: { source: 'OpenRouter key & credits API', needsToken: true },
  deepseek: { source: 'DeepSeek /user/balance', needsToken: true },
  moonshot: { source: 'Moonshot /v1/users/me/balance', needsToken: true },
  'zai-coding': { source: 'GLM Coding Plan quota endpoint', needsToken: true },
  'zai-balance': { source: 'Z.ai / Zhipu account balance', needsToken: true },
  'kimi-coding': { source: 'Kimi For Coding /usages', needsToken: true },
  minimax: { source: 'MiniMax /v1/token_plan/remains', needsToken: true },
  'xiaomi-token-plan': { source: 'Xiaomi MiMo token plan', needsToken: true },
  'xiaomi-mimo': { source: 'Xiaomi MiMo /v1/platform/balance', needsToken: true },
  stepfun: { source: 'StepFun /v1/accounts', needsToken: true },
  novita: { source: 'Novita AI /openapi/v1/billing/balance/detail', needsToken: true },
  ppio: { source: 'PPIO /openapi/v1/billing/balance/detail', needsToken: true },
  deepinfra: { source: 'DeepInfra /v1/me · checklist.stripe_balance', needsToken: true },
  modelscope: { source: 'ModelScope /openapi/v1/magicubes/balance', needsToken: true },
  'vercel-ai-gateway': { source: 'Vercel AI Gateway /v1/credits', needsToken: true },
  aihubmix: { source: 'AIHubMix /dashboard/billing/remain（实验性）', experimental: true, needsToken: true },
  generic: { source: 'Custom JSON quota mapping', needsToken: false },
};

interface InMemoryCacheEntry {
  fetchedAt: number;
  result: QuotaResult;
}

export class QuotaService {
  private readonly cache = new Map<string, InMemoryCacheEntry>();
  private readonly inflight = new Map<string, Promise<QuotaResult>>();
  // A config change invalidates even persisted snapshots. Entries older than
  // this timestamp are still available as a stale fallback on failure, but
  // must not satisfy the TTL of the very next read.
  private cacheFloor = 0;
  private readonly providerCacheFloors = new Map<string, number>();
  private readonly fetchImpl: typeof fetch;
  private readonly getRouter: () => RouterState;
  private readonly db: GatewayDatabase;
  private ttlMs: number;

  constructor(getRouter: () => RouterState, db: GatewayDatabase, ttlMs: number, fetchImpl: typeof fetch = fetch) {
    this.getRouter = getRouter;
    this.db = db;
    this.ttlMs = ttlMs;
    this.fetchImpl = fetchImpl;
  }

  setTtl(ms: number): void {
    this.ttlMs = ms;
  }

  invalidate(providerId?: string): void {
    if (providerId) {
      this.cache.delete(providerId);
      this.providerCacheFloors.set(providerId, Date.now());
    } else {
      this.cache.clear();
      this.cacheFloor = Date.now();
    }
  }

  private adapterFor(provider: ProviderRuntime): string | null {
    const explicit = normalizeAdapterName(str(provider.quotaConfig?.adapter) ?? undefined);
    if (explicit === 'none') return 'none';
    if (explicit) return explicit;
    return autoAdapter(provider.id);
  }

  private cached(providerId: string): InMemoryCacheEntry | null {
    const memory = this.cache.get(providerId);
    if (memory) return memory;
    const stored = this.db.getQuotaCache(providerId);
    if (!stored) return null;
    const payload = stored.payload;
    const data = isObj(payload.data) ? payload.data as unknown as QuotaData : undefined;
    if (!data) return null;
    const entry: InMemoryCacheEntry = {
      fetchedAt: stored.fetchedAt,
      result: {
        status: 'ok',
        adapter: str(payload.adapter),
        ...(str(payload.source) ? { source: str(payload.source)! } : {}),
        ...(payload.experimental === true ? { experimental: true } : {}),
        fetchedAt: new Date(stored.fetchedAt).toISOString(),
        durationMs: 0,
        data,
      },
    };
    this.cache.set(providerId, entry);
    return entry;
  }

  private async dispatchAdapter(provider: ProviderRuntime, adapter: string, cfg: QuotaConfigLike, token: string | null, captureRaw?: (body: unknown) => void): Promise<QuotaData> {
    const timeoutMs = num(cfg.timeout_ms) ?? 15_000;
    const auth = cfg.auth ?? (adapter === 'zai-coding' || adapter === 'zai-balance'
      ? (provider.id === 'zhipuai' || provider.id === 'zhipuai-coding-plan' ? 'raw' : (adapter === 'zai-balance' ? 'bearer' : 'raw'))
      : 'bearer');
    switch (adapter) {
      case 'opencode': return adapterOpenCode(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'anthropic-oauth': return adapterAnthropicOAuth(provider, cfg, this.fetchImpl, timeoutMs);
      case 'openai-codex': return adapterCodex(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'github-copilot': return adapterGithubCopilot(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'openrouter': return adapterOpenRouter(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'deepseek': return adapterDeepSeek(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'moonshot': return adapterMoonshot(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'zai-coding': return adapterZaiCoding(provider, { ...cfg, auth }, token, this.fetchImpl, timeoutMs);
      case 'zai-balance': return adapterZaiBalance(provider, { ...cfg, auth }, token, this.fetchImpl, timeoutMs);
      case 'kimi-coding': return adapterKimi(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'minimax': return adapterMiniMax(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'xiaomi-token-plan': return adapterXiaomiTokenPlan(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'xiaomi-mimo': return adapterXiaomiMimo(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'stepfun': return adapterStepFun(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'novita': return adapterNovita(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'ppio': return adapterPpio(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'deepinfra': return adapterDeepInfra(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'modelscope': return adapterModelScope(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'vercel-ai-gateway': return adapterVercelGateway(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'aihubmix': return adapterAiHubMix(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'commandcode': return adapterCommandCode(provider, cfg, token, this.fetchImpl, timeoutMs);
      case 'generic': return adapterGeneric(provider, cfg, token, this.fetchImpl, timeoutMs, captureRaw);
      default: throw new UnsupportedQuota(`Unsupported quota adapter ${adapter}`);
    }
  }

  private async runProvider(provider: ProviderRuntime, adapter: string, cfg: QuotaConfigLike, start: number): Promise<QuotaResult> {
    const info = ADAPTER_INFO[adapter];
    if (!info) {
      return {
        status: 'unsupported', adapter, fetchedAt: null, durationMs: Date.now() - start,
        error: `未知的额度适配器 "${adapter}"。支持 generic 自定义映射，或配置 adapter: none 关闭。`,
      };
    }
    const token = quotaToken(provider.credentials);
    if (info.needsToken && !token) {
      return {
        status: 'unconfigured', adapter, source: info.source, experimental: info.experimental,
        fetchedAt: null, durationMs: Date.now() - start,
        error: '未配置可用于查询额度的凭据（api_key 或 access_token）',
      };
    }
    if (adapter === 'generic' && !str(cfg.endpoint)) {
      return {
        status: 'unsupported', adapter, fetchedAt: null, durationMs: Date.now() - start,
        error: 'generic 额度适配器需要配置 overrides.quota.endpoint',
      };
    }
    try {
      const data = await this.dispatchAdapter(provider, adapter, cfg, token);
      const status: QuotaResult['status'] = data.windows.length === 0 && !data.balance && !(data.extras && data.extras.length > 0) ? 'partial' : 'ok';
      const result: QuotaResult = {
        status, adapter, source: info.source, ...(info.experimental ? { experimental: true } : {}),
        fetchedAt: new Date().toISOString(), durationMs: Date.now() - start, data,
      };
      this.cache.set(provider.id, { fetchedAt: Date.now(), result });
      try {
        this.db.setQuotaCache(provider.id, Date.now(), {
          adapter, source: info.source, experimental: info.experimental === true, data,
        });
      } catch {
        // A quota cache write failure must not hide a successful live result.
      }
      return result;
    } catch (error) {
      if (error instanceof UnsupportedQuota) {
        return {
          status: 'unsupported', adapter, source: info.source, ...(info.experimental ? { experimental: true } : {}),
          fetchedAt: null, durationMs: Date.now() - start, error: error.message,
        };
      }
      if (error instanceof OptionalAdapterUnavailable) {
        return {
          status: 'unsupported', adapter, source: info.source, ...(info.experimental ? { experimental: true } : {}),
          fetchedAt: null, durationMs: Date.now() - start, error: error.message,
        };
      }
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      const previous = this.cached(provider.id);
      if (previous) {
        return {
          ...previous.result,
          status: 'error',
          stale: true,
          fetchedAt: new Date(previous.fetchedAt).toISOString(),
          durationMs: Date.now() - start,
          error: `刷新失败，显示上次成功快照：${message}`,
        };
      }
      return {
        status: 'error', adapter, source: info.source, ...(info.experimental ? { experimental: true } : {}),
        fetchedAt: null, durationMs: Date.now() - start, error: message,
      };
    }
  }

  /**
   * Dry-run an unsaved quota mapping against the provider's credentials. No
   * cache or database snapshot is written; the raw response is returned for
   * path discovery (truncated when very large).
   */
  async preview(providerId: string, draft?: unknown): Promise<{
    ok: boolean;
    status: QuotaResult['status'];
    adapter: string | null;
    source?: string;
    experimental?: boolean;
    data?: QuotaData;
    error?: string;
    raw?: unknown;
    durationMs: number;
  }> {
    const start = Date.now();
    const provider = this.getRouter().providers.get(providerId);
    if (!provider) return { ok: false, status: 'unsupported', adapter: null, error: `未找到服务商 "${providerId}"`, durationMs: 0 };
    const saved = provider.quotaConfig ?? {};
    const incoming = isObj(draft) ? draft : {};
    const cfg = { ...saved, ...incoming } as QuotaConfigLike;
    if (cfg.api_key === SECRET_SENTINEL) {
      if (str(saved.api_key)) cfg.api_key = saved.api_key;
      else delete cfg.api_key;
    }
    const explicit = normalizeAdapterName(str(cfg.adapter) ?? undefined);
    const adapter = explicit === 'none' ? 'none' : (explicit ?? autoAdapter(provider.id));
    if (!adapter || adapter === 'none') {
      return { ok: false, status: 'unsupported', adapter: null, error: '该服务商没有可用的自动额度适配器；可以切换到「自定义 JSON 接口」或「关闭查询」。', durationMs: Date.now() - start };
    }
    const info = ADAPTER_INFO[adapter];
    if (!info) return { ok: false, status: 'unsupported', adapter, error: `未知的额度适配器 "${adapter}"`, durationMs: Date.now() - start };
    const token = quotaToken(provider.credentials);
    if (info.needsToken && !token) {
      return { ok: false, status: 'unconfigured', adapter, source: info.source, experimental: info.experimental, error: '未配置可用于查询额度的凭据（api_key 或 access_token）', durationMs: Date.now() - start };
    }
    let raw: unknown;
    try {
      const data = await this.dispatchAdapter(provider, adapter, cfg, token, (body) => { raw = body; });
      const status: QuotaResult['status'] = data.windows.length === 0 && !data.balance && !(data.extras && data.extras.length > 0) ? 'partial' : 'ok';
      let rawPreview: unknown;
      if (raw !== undefined) {
        try {
          const text = JSON.stringify(raw);
          rawPreview = text.length > 40_000
            ? { truncated: true, bytes: text.length, topLevelKeys: isObj(raw) ? Object.keys(raw) : [] }
            : raw;
        } catch {
          rawPreview = undefined;
        }
      }
      return {
        ok: status === 'ok',
        status,
        adapter,
        source: info.source,
        ...(info.experimental ? { experimental: true } : {}),
        data,
        ...(rawPreview !== undefined ? { raw: rawPreview } : {}),
        durationMs: Date.now() - start,
      };
    } catch (error) {
      const unsupported = error instanceof UnsupportedQuota || error instanceof OptionalAdapterUnavailable;
      return {
        ok: false,
        status: unsupported ? 'unsupported' : 'error',
        adapter,
        source: info.source,
        ...(info.experimental ? { experimental: true } : {}),
        error: redactSecrets(error instanceof Error ? error.message : String(error)),
        durationMs: Date.now() - start,
      };
    }
  }

  private async getProviderCard(provider: ProviderRuntime, force: boolean): Promise<QuotaResult> {
    const start = Date.now();
    const explicit = normalizeAdapterName(str(provider.quotaConfig?.adapter) ?? undefined);
    const adapter = this.adapterFor(provider);
    if (!adapter || adapter === 'none') {
      return {
        status: 'unsupported', adapter: null, fetchedAt: null, durationMs: 0,
        error: '该服务商暂无内置额度适配器；网关仍会记录它经本网关产生的本地用量。可在 overrides.quota 配置 generic JSON 映射或 adapter: none。',
      };
    }
    // An Anthropic API key has no OAuth subscription quota. Avoid pretending a
    // configured inference key is an error on the card.
    if (adapter === 'anthropic-oauth' && !provider.quotaConfig?.endpoint) {
      const c = provider.credentials;
      if (!c.accessToken && !c.apiKey?.startsWith('sk-ant-oat')) {
        return {
          status: 'unsupported', adapter, source: ADAPTER_INFO[adapter]!.source, fetchedAt: null, durationMs: 0,
          error: 'Anthropic API Key 不提供订阅额度查询；请为 Claude 订阅配置 credentials.access_token（OAuth 令牌，需 user:profile 权限），或将此 provider 的 overrides.quota 配置为 generic 自定义接口。',
        };
      }
    }
    const cfg = provider.quotaConfig ?? {};
    const info = ADAPTER_INFO[adapter];
    if (info?.needsToken && !quotaToken(provider.credentials)) {
      return {
        status: 'unconfigured', adapter, source: info.source, ...(info.experimental ? { experimental: true } : {}),
        fetchedAt: null, durationMs: Date.now() - start, error: '未配置可用于查询额度的凭据（api_key 或 access_token）',
      };
    }
    const existing = this.cached(provider.id);
    const floor = this.providerCacheFloors.get(provider.id) ?? this.cacheFloor;
    if (!force && existing && existing.fetchedAt >= floor && Date.now() - existing.fetchedAt < this.ttlMs) return existing.result;
    const running = this.inflight.get(provider.id);
    if (running) return running;
    const task = this.runProvider(provider, adapter, cfg, start).finally(() => {
      this.inflight.delete(provider.id);
    });
    this.inflight.set(provider.id, task);
    return task;
  }

  async getCards(options: { refresh?: boolean } = {}): Promise<{ cards: QuotaCard[]; fetchedAt: string; ttlSeconds: number }> {
    const router = this.getRouter();
    const since = Date.now() - 86_400_000;
    const localUsage = this.db.localUsageByProvider(since);
    const providers = [...router.providers.values()];
    const results = await Promise.all(providers.map(async (provider): Promise<QuotaCard> => {
      const base = await this.getProviderCard(provider, options.refresh === true);
      const local = localUsage.get(provider.id) ?? { requests: 0, tokens: 0, costUsd: 0, pricedRequests: 0 };
      return {
        ...base,
        providerId: provider.id,
        providerName: provider.name,
        configured: provider.config.custom !== true ? true : true,
        local: { window: '24h', ...local },
      };
    }));
    return { cards: results, fetchedAt: new Date().toISOString(), ttlSeconds: Math.round(this.ttlMs / 1000) };
  }
}
