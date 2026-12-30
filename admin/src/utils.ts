export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}
export function fmtInt(n: any): string { return Number(n ?? 0).toLocaleString('en-US'); }
export function fmtTokens(n: any): string {
  const v = Number(n ?? 0);
  if (v >= 1e12) return `${(v / 1e12).toFixed(2)} 万亿`;
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)} 万`;
  return fmtInt(v);
}
export function fmtNumberCompact(n: any): string {
  const v = Number(n ?? 0);
  if (v === 0) return '0';
  if (v >= 1e12) return `${(v / 1e12).toFixed(2)} 万亿`;
  if (v >= 1e8) return `${(v / 1e8).toFixed(v >= 1e9 ? 0 : 1)} 亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(v >= 1e5 ? 0 : 1)} 万`;
  return Number.isInteger(v) ? fmtInt(v) : v.toFixed(1);
}
export function fmtCost(n: any, digits: number | null = null): string {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  const v = Number(n);
  if (v === 0) return '$0.00';
  const abs = Math.abs(v);
  let d = digits;
  if (d === null) d = abs < 0.001 ? 6 : abs < 0.1 ? 5 : abs < 10 ? 4 : 2;
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: Math.min(d, 4), maximumFractionDigits: d })}`;
}
export function fmtMoney(value: any, currency = 'USD'): string {
  const v = Number(value ?? 0);
  const cur = String(currency || 'USD').toUpperCase();
  const digits = Math.abs(v) < 0.01 && v !== 0 ? 4 : 2;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v);
  } catch {
    return `${v.toFixed(digits)} ${cur}`;
  }
}
export function fmtDuration(ms: any): string {
  if (ms === null || ms === undefined) return '—';
  const v = Number(ms);
  if (!Number.isFinite(v)) return '—';
  if (v < 1000) return `${Math.round(v)} 毫秒`;
  if (v < 60000) return `${(v / 1000).toFixed(2)} 秒`;
  return `${Math.floor(v / 60000)} 分 ${Math.round((v % 60000) / 1000)} 秒`;
}
export function fmtDateTime(ts: any, fullYear = true): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const opts: Intl.DateTimeFormatOptions = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
  if (fullYear) opts.year = 'numeric';
  return d.toLocaleString('zh-CN', opts).replace(/\//g, '-');
}
export function fmtShortTime(ts: any): string {
  return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).replace(/\//g, '-');
}
export function relativeTime(targetMs: number, now = Date.now()): string {
  let diff = targetMs - now;
  const future = diff > 0;
  diff = Math.abs(diff);
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [['day', 86400000], ['hour', 3600000], ['minute', 60000], ['second', 1000]];
  for (const [unit, size] of units) {
    if (diff >= size || unit === 'second') {
      const value = Math.round(diff / size);
      try { return new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' }).format(future ? value : -value, unit); }
      catch { return future ? `${value} 后` : `${value} 前`; }
    }
  }
  return '';
}
export function fmtReset(iso: any): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  if (t <= Date.now()) return '已到重置时间';
  return `${relativeTime(t)}重置`;
}
export function localDateKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function tzOffsetMinutes(): number { return -new Date().getTimezoneOffset(); }
export function isPlainObject(value: any): boolean { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function clone<T>(value: T): T { return structuredClone(value); }
export function maskGatewayKey(key: any): string {
  const value = String(key || '');
  if (value.length <= 10) return `${value.slice(0, 2)}••••`;
  return `${value.slice(0, 6)}••••••${value.slice(-4)}`;
}
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export const CLIENT_PROTOCOLS: Record<string, { short: string; label: string; cls: string }> = {
  'openai-chat': { short: 'OPENAI', label: 'OpenAI 对话接口', cls: '' },
  anthropic: { short: 'CLAUDE', label: 'Anthropic 消息接口', cls: 'claude' },
  'openai-responses': { short: 'RESPONSES', label: 'OpenAI 响应接口', cls: 'responses' },
};
export const UPSTREAM_PROTOCOLS: Record<string, string> = { openai: 'OpenAI 对话', anthropic: 'Anthropic 消息', 'openai-responses': 'OpenAI 响应' };
export const PRICING_META: Record<string, { label: string; cls: string }> = {
  estimated: { label: '按 models.dev 估算', cls: 'info' },
  free: { label: '免费模型（$0）', cls: 'success' },
  unpriced: { label: '缺少定价元数据', cls: 'warn' },
  no_usage: { label: '上游未返回用量', cls: '' },
  upstream_reported: { label: '上游直接报告的费用', cls: 'violet' },
};
export const HEALTH_META: Record<string, { label: string; cls: string }> = {
  healthy: { label: '健康', cls: 'success' }, degraded: { label: '降级', cls: 'warn' }, unhealthy: { label: '异常', cls: 'danger' },
  cooldown: { label: '冷却中', cls: 'warn' }, idle: { label: '待命', cls: '' }, unconfigured: { label: '未就绪', cls: 'danger' },
};

// 请求日历使用固定下界，而不是随样本分布漂移的相对分位数。
export const REQUEST_CALENDAR_THRESHOLDS = [100, 300, 500, 1000] as const;
/** 0 次为 0 档；1–99 / 100–299 / 300–499 / 500–999 / 1000+ 依次为 1–5 档。 */
export function requestCalendarLevel(requests: any): number {
  const value = Number(requests ?? 0);
  if (!Number.isFinite(value) || value <= 0) return 0;
  for (let i = 0; i < REQUEST_CALENDAR_THRESHOLDS.length; i++) {
    if (value < REQUEST_CALENDAR_THRESHOLDS[i]!) return i + 1;
  }
  return REQUEST_CALENDAR_THRESHOLDS.length + 1;
}

/**
 * Apply a bulk check/uncheck only to the currently visible model IDs.
 * Selections outside the visible search results are always preserved.
 */
export function updateVisibleSelection(
  selected: ReadonlySet<string>,
  visibleIds: readonly string[],
  select: boolean,
): Set<string> {
  const next = new Set(selected);
  for (const id of visibleIds) {
    if (select) next.add(id);
    else next.delete(id);
  }
  return next;
}

export interface ModelFamily {
  key: string;
  label: string;
}
const MODEL_FAMILY_ALIASES: Record<string, string> = {
  chatgpt: 'gpt', sonnet: 'claude', opus: 'claude', haiku: 'claude',
};
const MODEL_FAMILY_LABELS: Record<string, string> = {
  gpt: 'GPT', claude: 'Claude', deepseek: 'DeepSeek', qwen: 'Qwen', gemini: 'Gemini',
  llama: 'Llama', mistral: 'Mistral', mixtral: 'Mixtral', gemma: 'Gemma', grok: 'Grok',
  kimi: 'Kimi', glm: 'GLM', minimax: 'MiniMax', doubao: '豆包', hunyuan: '混元',
  ernie: '文心', yi: 'Yi', phi: 'Phi', command: 'Command', nova: 'Nova', palm: 'PaLM',
  'o-series': 'OpenAI o 系列',
};

/**
 * Infer a model family from its model ID (or display name as a fallback).
 * Works for namespaced IDs such as "deepseek/deepseek-chat", "vendor/Claude-...",
 * and versioned prefixes such as qwen3-235b / Llama-3.3-70B.
 */
export function modelFamily(id: string, displayName = ''): ModelFamily {
  const candidates = [id, displayName].map((v) => String(v || '').trim()).filter(Boolean);
  for (const candidate of candidates) {
    const base = (candidate.split(/[/:]/).filter(Boolean).pop() || candidate).toLowerCase().replace(/^[@~]+/, '').replace(/^models?[-_.]/, '');
    if (!base) continue;
    if (/^o[1-9](?:[-_.]|$)/.test(base)) return { key: 'o-series', label: MODEL_FAMILY_LABELS['o-series']! };
    const letters = /^[a-z]+/.exec(base)?.[0] || '';
    const token = letters.length >= 2 ? letters : (base.split(/[-_.\s]/)[0] || base).replace(/[^a-z0-9]/g, '').replace(/\d+$/, '');
    if (!token) continue;
    const key = MODEL_FAMILY_ALIASES[token] || token;
    return { key, label: MODEL_FAMILY_LABELS[key] || `${key.charAt(0).toUpperCase()}${key.slice(1)}` };
  }
  return { key: 'other', label: '其他模型' };
}

export interface ModelFamilyGroup<T> extends ModelFamily { models: T[] }
/** Group models by automatically detected family; stable alphabetic ordering by label. */
export function groupModelsByFamily<T>(models: readonly T[], getId: (model: T) => string, getName: (model: T) => string = () => ''): ModelFamilyGroup<T>[] {
  const groups = new Map<string, ModelFamilyGroup<T>>();
  for (const model of models) {
    const family = modelFamily(getId(model), getName(model));
    let group = groups.get(family.key);
    if (!group) { group = { ...family, models: [] }; groups.set(family.key, group); }
    group.models.push(model);
  }
  return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }));
}

export interface PrioritySource { priority?: number | null; providerId?: string }

/** Sort sources in the same order the router tries them: highest priority first. */
export function sortSourcesByPriority<T extends PrioritySource>(sources: readonly T[] | undefined | null): T[] {
  return [...(sources || [])].sort((a, b) => {
    const pa = Number(a.priority);
    const pb = Number(b.priority);
    const safeA = Number.isFinite(pa) ? pa : -Infinity;
    const safeB = Number.isFinite(pb) ? pb : -Infinity;
    return safeB - safeA || String(a.providerId || '').localeCompare(String(b.providerId || ''));
  });
}

/** Highest provider priority for a model, or null when it has no usable source. */
export function modelTopPriority(model: { sources?: readonly PrioritySource[] | null }): number | null {
  const ordered = sortSourcesByPriority(model.sources);
  const top = Number(ordered[0]?.priority);
  return ordered.length > 0 && Number.isFinite(top) ? top : null;
}

/**
 * Model directory ordering: models backed by a higher-priority provider come
 * first; ties fall back to the stable model ID so results are deterministic.
 * Unknown priority goes last.
 */
export function sortModelsByProviderPriority<T extends { id?: string; sources?: readonly PrioritySource[] | null }>(models: readonly T[]): T[] {
  return [...models].sort((a, b) => {
    const pa = modelTopPriority(a);
    const pb = modelTopPriority(b);
    if (pa !== pb) {
      if (pa === null) return 1;
      if (pb === null) return -1;
      return pb - pa;
    }
    return String(a.id || '').localeCompare(String(b.id || ''), 'en', { sensitivity: 'base' });
  });
}

const PALETTES = [
  ['#38dcb2', '#2bb7d9', '#b8ffe9'], ['#4cc9f0', '#6384f7', '#c4efff'],
  ['#f6c453', '#f59e0b', '#ffe6a6'], ['#a78bfa', '#818cf8', '#d9ceff'],
  ['#fb7185', '#f472b6', '#ffd0d8'], ['#60a5fa', '#38bdf8', '#c7e3ff'],
  ['#34d399', '#84cc16', '#c9ffd9'], ['#f97316', '#fb7185', '#ffd3bc'],
];
export function providerPalette(id: any): string[] {
  let hash = 0;
  for (const ch of String(id || '')) hash = ((hash * 31) + ch.charCodeAt(0)) >>> 0;
  return PALETTES[hash % PALETTES.length]!;
}
export function protocolBadge(protocol: string) {
  const meta = CLIENT_PROTOCOLS[protocol] || { short: protocol || '—', cls: '' };
  return meta;
}
