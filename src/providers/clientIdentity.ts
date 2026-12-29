import type { IncomingHttpHeaders } from 'node:http';

export interface ClientIdentity {
  name: string;
  version: string | null;
  userAgent: string | null;
  ip: string | null;
  meta: Record<string, string>;
}

const MAX_META_KEYS = 48;
const MAX_META_VALUE = 400;
// Never persist authentication material. Identification headers are metadata;
// an API key accidentally placed in a custom header must not enter SQLite.
const SENSITIVE_HEADER = /(authorization|cookie|api[-_]?key|apikey|token|secret|password|passwd|credential|signature|private[-_]?key|auth)/i;
const EXTRA_IDENTITY_HEADERS = new Set(['originator', 'referer', 'origin', 'via', 'traceparent', 'tracestate', 'baggage', 'forwarded', 'true-client-ip', 'cf-connecting-ip', 'cf-ipcountry', 'x-real-ip']);

function headerValue(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  if (Array.isArray(value)) return value.join(', ').trim() || null;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseProductVersion(value: string): { name: string; version: string | null } {
  const cleaned = value.trim();
  const match = /^([A-Za-z0-9_.+-]+)(?:[\/ ]([0-9][A-Za-z0-9_.+-]*))?/.exec(cleaned);
  return { name: match?.[1] ?? cleaned.slice(0, 80), version: match?.[2] ?? null };
}

const UA_PATTERNS: Array<{ re: RegExp; name: string }> = [
  { re: /\b(workbuddy)\b/i, name: 'WorkBuddy' },
  { re: /\b(claude[-_ ]?(?:code|cli)|claude-cli)\b/i, name: 'Claude Code' },
  { re: /\b(codex_cli_rs|codex-cli|openai-codex)\b/i, name: 'Codex CLI' },
  { re: /\bopencode\b/i, name: 'OpenCode' },
  { re: /\bcursor\b/i, name: 'Cursor' },
  { re: /\b(windsurf|codeium)\b/i, name: 'Windsurf' },
  { re: /\b(roo[-_ ]?code|roocode)\b/i, name: 'Roo Code' },
  { re: /\b(github[-_ ]?copilot|copilot)\b/i, name: 'GitHub Copilot' },
  { re: /\bcline\b/i, name: 'Cline' },
  { re: /\bcherry[-_ ]?studio\b/i, name: 'Cherry Studio' },
  { re: /\blobe[-_ ]?chat\b/i, name: 'LobeChat' },
  { re: /\bchatbox\b/i, name: 'Chatbox' },
  { re: /\bopen[-_ ]?webui\b/i, name: 'Open WebUI' },
  { re: /\blibrechat\b/i, name: 'LibreChat' },
  { re: /\bdify\b/i, name: 'Dify' },
  { re: /\bn8n\b/i, name: 'n8n' },
  { re: /\blangchain\b/i, name: 'LangChain' },
  { re: /\bollama\b/i, name: 'Ollama' },
  { re: /\bpostmanruntime\b/i, name: 'Postman' },
  { re: /\binsomnia\b/i, name: 'Insomnia' },
  { re: /\bopenai\/(?:js|node)\b/i, name: 'OpenAI Node SDK' },
  { re: /\bopenai\/(?:python|py)\b/i, name: 'OpenAI Python SDK' },
  { re: /\banthropic\/(?:js|node)\b/i, name: 'Anthropic Node SDK' },
  { re: /\banthropic\/(?:python|py)\b/i, name: 'Anthropic Python SDK' },
];

function detectClient(headers: IncomingHttpHeaders, meta: Record<string, string>): { name: string; version: string | null } {
  const ua = headerValue(headers, 'user-agent') || '';
  // 1) Explicit application identity headers win over generic HTTP libraries.
  for (const key of ['x-client-name', 'x-app-name', 'x-application-name', 'x-tool-name', 'x-app', 'x-application', 'x-tool', 'x-source', 'x-request-source', 'x-title']) {
    const value = meta[key];
    if (value) {
      const explicitVersion = meta['x-client-version'] || meta['x-app-version'] || meta['x-tool-version'] || meta['x-version'] || null;
      return { name: value.slice(0, 100), version: explicitVersion?.slice(0, 60) ?? null };
    }
  }
  const explicitVersion = meta['x-client-version'] || meta['x-app-version'] || meta['x-tool-version'] || null;
  // 2) Known AI clients / SDKs in User-Agent. This comes before `originator`
  // because wrappers (for example WorkBuddy embedding a Codex runtime) may
  // forward originator: codex_cli_rs while their own User-Agent identifies
  // the actual application the user is running.
  const known = parseKnownUserAgent(ua);
  if (known) return { name: known.name, version: explicitVersion || known.version };
  // 3) Codex/other CLI originator header: "codex_cli_rs/0.42.0".
  const originator = meta.originator;
  if (originator) {
    const parsed = parseProductVersion(originator);
    const mapped = parseKnownUserAgent(originator);
    if (mapped) return mapped;
    if (parsed.name) return { name: parsed.name.slice(0, 100), version: parsed.version };
  }
  // 4) Stainless-generated SDK headers (OpenAI / Anthropic official SDKs).
  if (meta['x-stainless-lang'] || meta['x-stainless-package-version']) {
    const lang = meta['x-stainless-lang'] || meta['x-stainless-runtime'] || '';
    const sdk = /\banthropic\b/i.test(`${ua} ${meta['x-stainless-package-version'] || ''}`) ? 'Anthropic SDK' : /\bopenai\b/i.test(ua) ? 'OpenAI SDK' : 'Stainless SDK';
    return { name: `${sdk}${lang ? ` (${lang})` : ''}`.slice(0, 100), version: explicitVersion || meta['x-stainless-package-version'] || parseProductVersion(ua).version };
  }
  // 5) Generic product token, e.g. "my-tool/1.2.3" or curl/8.0.
  if (ua) {
    if (/^Mozilla\/5\.0/i.test(ua)) {
      if (/\bEdg\//i.test(ua)) return { name: 'Microsoft Edge', version: /\bEdg\/([0-9.]+)/i.exec(ua)?.[1] ?? null };
      if (/\bChrome\//i.test(ua)) return { name: 'Chrome', version: /\bChrome\/([0-9.]+)/i.exec(ua)?.[1] ?? null };
      if (/\bFirefox\//i.test(ua)) return { name: 'Firefox', version: /\bFirefox\/([0-9.]+)/i.exec(ua)?.[1] ?? null };
      if (/\bSafari\//i.test(ua)) return { name: 'Safari', version: /\bVersion\/([0-9.]+)/i.exec(ua)?.[1] ?? null };
      return { name: 'Browser', version: null };
    }
    const parsed = parseProductVersion(ua);
    if (parsed.name) return { name: parsed.name.slice(0, 100), version: explicitVersion || parsed.version };
  }
  return { name: '未知客户端', version: null };
}

function parseKnownUserAgent(value: string): { name: string; version: string | null } | null {
  let version: string | null = null;
  for (const pattern of UA_PATTERNS) {
    const match = pattern.re.exec(value);
    if (match) {
      const ver = /[\/ @]([0-9][A-Za-z0-9_.+-]*)/.exec(value);
      version = ver?.[1] ?? null;
      return { name: pattern.name, version };
    }
  }
  return null;
}

/**
 * Build a privacy-conscious client fingerprint from request headers. We keep
 * vendor-specific `x-*` headers and common proxy/trace headers but reject any
 * header whose name smells like authentication material.
 */
export function extractClientIdentity(headers: IncomingHttpHeaders, ip: string | null): ClientIdentity {
  const meta: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const name = rawName.toLowerCase();
    if (name === 'user-agent') continue;
    const capture = (name.startsWith('x-') || EXTRA_IDENTITY_HEADERS.has(name)) && !SENSITIVE_HEADER.test(name);
    if (!capture) continue;
    const value = (Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue)).trim();
    if (!value) continue;
    meta[name] = value.slice(0, MAX_META_VALUE);
    if (Object.keys(meta).length >= MAX_META_KEYS) break;
  }
  const userAgent = headerValue(headers, 'user-agent');
  const detected = detectClient(headers, meta);
  const forwarded = headerValue(headers, 'x-forwarded-for') || headerValue(headers, 'x-real-ip') || headerValue(headers, 'cf-connecting-ip');
  // request.ip already honors Fastify trustProxy; only fall back to raw headers
  // when the socket address is absent. Display the direct peer first.
  const directIp = (ip || forwarded?.split(',')[0]?.trim() || null)?.replace(/^::ffff:/, '') ?? null;
  return { name: detected.name.slice(0, 120), version: detected.version?.slice(0, 80) ?? null, userAgent: userAgent?.slice(0, 800) ?? null, ip: directIp?.slice(0, 100) ?? null, meta };
}
