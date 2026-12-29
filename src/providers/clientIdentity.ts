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

// Plain HTTP libraries / runtimes. When one of these is the whole User-Agent,
// SDK headers are more informative than the transport token. Any other
// product token is treated as the real application and is never hidden behind
// a generic "Stainless SDK" label.
const GENERIC_UA_PRODUCTS = new Set([
  'node', 'nodejs', 'node.js', 'node-fetch', 'undici', 'axios', 'got', 'superagent', 'needle',
  'python', 'python-requests', 'python-urllib', 'python-urllib3', 'urllib3', 'requests', 'httpx', 'aiohttp',
  'okhttp', 'java', 'go-http-client', 'go', 'curl', 'wget', 'libwww-perl', 'libwww', 'httpie', 'powershell',
  'guzzlehttp', 'guzzle', 'faraday', 'reqwest', 'hyper', 'bun', 'deno', 'dotnet', 'ruby', 'php', 'dart', 'dio',
  'ktor', 'unitywebrequest', 'stainless',
]);

function browserIdentity(ua: string): { name: string; version: string | null } | null {
  if (!/^Mozilla\/5\.0/i.test(ua)) return null;
  if (/\bEdg\//i.test(ua)) return { name: 'Microsoft Edge', version: /\bEdg\/([0-9.]+)/i.exec(ua)?.[1] ?? null };
  if (/\bChrome\//i.test(ua)) return { name: 'Chrome', version: /\bChrome\/([0-9.]+)/i.exec(ua)?.[1] ?? null };
  if (/\bFirefox\//i.test(ua)) return { name: 'Firefox', version: /\bFirefox\/([0-9.]+)/i.exec(ua)?.[1] ?? null };
  if (/\bSafari\//i.test(ua)) return { name: 'Safari', version: /\bVersion\/([0-9.]+)/i.exec(ua)?.[1] ?? null };
  return { name: 'Browser', version: null };
}

function applicationUserAgentIdentity(ua: string): { name: string; version: string | null } | null {
  if (!ua || /^Mozilla\/5\.0/i.test(ua)) return null;
  const parsed = parseProductVersion(ua);
  if (!parsed.name || GENERIC_UA_PRODUCTS.has(parsed.name.toLowerCase())) return null;
  if (parsed.version) return { name: parsed.name.slice(0, 100), version: parsed.version };
  // No version token to isolate: expose the complete User-Agent so an unknown
  // custom client is still visible in the log instead of becoming "unknown".
  return { name: ua.slice(0, 120), version: null };
}

const UA_PATTERNS: Array<{ re: RegExp; name: string }> = [
  { re: /\bdeepseek[-_ ]?harness\b|\bdsh-profile\b/i, name: 'DeepSeek Harness' },
  { re: /\bcommand[-_ ]?code\b/i, name: 'Command Code' },
  { re: /\bminimax[-_ ]?code\b/i, name: 'MiniMax Code' },
  { re: /(?:^|\s)pi\/[0-9]|\bpi[-_ ]?coding[-_ ]?agent\b/i, name: 'Pi' },
  { re: /\b(workbuddy)\b/i, name: 'WorkBuddy' },
  { re: /\bclaude[-_ ]?(?:code|cli)\b/i, name: 'Claude Code' },
  { re: /\b(?:codex_cli_rs|codex-cli-rs|codex-cli|openai-codex|codex)\b/i, name: 'Codex CLI' },
  { re: /\bopencode\b/i, name: 'OpenCode' },
  { re: /\bcursor\b/i, name: 'Cursor' },
  { re: /\b(windsurf|codeium)\b/i, name: 'Windsurf' },
  { re: /\b(roo[-_ ]?code|roocode)\b/i, name: 'Roo Code' },
  { re: /\bgithub[-_ ]?copilot(?:[-_ ]?chat)?\b|\bcopilot(?:[-_ ]?chat)?\b/i, name: 'GitHub Copilot' },
  { re: /\bcline\b/i, name: 'Cline' },
  { re: /\bkilo[-_ ]?code\b/i, name: 'Kilo Code' },
  { re: /\bqwen[-_ ]?code\b/i, name: 'Qwen Code' },
  { re: /\bgemini[-_ ]?cli\b/i, name: 'Gemini CLI' },
  { re: /\bgrok[-_ ]?(?:cli|pager|shell)\b/i, name: 'Grok CLI' },
  { re: /\bantigravity\b/i, name: 'Antigravity' },
  { re: /\baider(?:[-_ ]?chat)?\b/i, name: 'Aider' },
  { re: /\bcontinue(?:[-_ ]?dev)?\b/i, name: 'Continue' },
  { re: /\bgoose(?:[-_ ]?cli)?\b/i, name: 'Goose' },
  { re: /\bcrush(?:[-_ ]?cli)?\b/i, name: 'Crush' },
  { re: /(?:^|\s)amp\/[0-9]|\bamp[-_ ]?cli\b/i, name: 'Amp' },
  { re: /\bzed(?:[-_ ]?industries)?\b/i, name: 'Zed' },
  { re: /\bwarp\b/i, name: 'Warp' },
  { re: /\bkiro(?:[-_ ]?cli)?\b/i, name: 'Kiro' },
  { re: /\btrae(?:[-_ ]?(?:ide|solo))?\b/i, name: 'Trae' },
  { re: /\bqoder\b/i, name: 'Qoder' },
  { re: /\bopen[-_ ]?hands\b/i, name: 'OpenHands' },
  { re: /\bopen[-_ ]?interpreter\b/i, name: 'Open Interpreter' },
  { re: /\bplandex\b/i, name: 'Plandex' },
  { re: /\bmistral[-_ ]?vibe\b|\bvibe[-_ ]?cli\b/i, name: 'Mistral Vibe' },
  { re: /\bcherry[-_ ]?studio\b/i, name: 'Cherry Studio' },
  { re: /\blobe[-_ ]?chat\b/i, name: 'LobeChat' },
  { re: /\bchatbox\b/i, name: 'Chatbox' },
  { re: /\bopen[-_ ]?webui\b/i, name: 'Open WebUI' },
  { re: /\blibrechat\b/i, name: 'LibreChat' },
  { re: /\bdify\b/i, name: 'Dify' },
  { re: /\bn8n\b/i, name: 'n8n' },
  { re: /\blangchain\b/i, name: 'LangChain' },
  { re: /\bllama[-_ ]?index\b/i, name: 'LlamaIndex' },
  { re: /\bollama\b/i, name: 'Ollama' },
  { re: /\bpostmanruntime\b/i, name: 'Postman' },
  { re: /\binsomnia\b/i, name: 'Insomnia' },
  { re: /\bsillytavern\b/i, name: 'SillyTavern' },
  { re: /\bbig[-_ ]?agi\b/i, name: 'Big-AGI' },
  { re: /\banything[-_ ]?llm\b/i, name: 'AnythingLLM' },
  { re: /\bchatwise\b/i, name: 'ChatWise' },
  { re: /\bnextchat\b/i, name: 'NextChat' },
  { re: /\btypingmind\b/i, name: 'TypingMind' },
  { re: /\bmsty\b/i, name: 'Msty' },
  { re: /\bjan(?:[-_ ]?ai)?\b/i, name: 'Jan' },
  { re: /\bchatgpt\b/i, name: 'ChatGPT' },
  { re: /\bclaude[-_ ]?(?:desktop|app)\b/i, name: 'Claude Desktop' },
  { re: /\bjetbrains\b/i, name: 'JetBrains IDE' },
  { re: /\bvisual studio code\b|\bvscode\b/i, name: 'Visual Studio Code' },
  { re: /\bopenai\/(?:js|node(?:js)?)\b/i, name: 'OpenAI Node SDK' },
  { re: /\bopenai\/(?:python|py)\b/i, name: 'OpenAI Python SDK' },
  { re: /\banthropic\/(?:js|node(?:js)?)\b/i, name: 'Anthropic Node SDK' },
  { re: /\banthropic\/(?:python|py)\b/i, name: 'Anthropic Python SDK' },
  { re: /\bgoogle[-_ ]?genai(?:[-_ ]?sdk)?\b/i, name: 'Google GenAI SDK' },
];

// Vendor-specific integration headers for tools that otherwise use a generic
// SDK User-Agent. Explicit x-client-name / x-app-name headers still win first.
const HEADER_APP_HINTS: Array<{ key: string; name: string; versionKey?: string }> = [
  { key: 'x-command-code-version', name: 'Command Code', versionKey: 'x-command-code-version' },
  { key: 'x-opencode-session', name: 'OpenCode' },
  { key: 'x-workbuddy-workspace', name: 'WorkBuddy' },
  { key: 'x-grok-client-identifier', name: 'Grok CLI', versionKey: 'x-grok-client-version' },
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
  const explicitVersion = meta['x-client-version'] || meta['x-app-version'] || meta['x-tool-version'] || meta['x-version'] || null;
  // 2) Known vendor integration headers (Command Code, OpenCode, WorkBuddy,
  // Grok CLI and the Qwen Code UA forwarded in x-dashscope-useragent).
  const knownUserAgent = parseKnownUserAgent(ua);
  for (const hint of HEADER_APP_HINTS) {
    if (!meta[hint.key]) continue;
    const hintVersion = hint.versionKey ? meta[hint.versionKey] : null;
    const uaVersion = knownUserAgent?.name === hint.name ? knownUserAgent.version : null;
    return { name: hint.name, version: explicitVersion?.slice(0, 60) ?? hintVersion?.slice(0, 60) ?? uaVersion?.slice(0, 60) ?? null };
  }
  const dashscopeUa = meta['x-dashscope-useragent'];
  if (dashscopeUa) {
    const fromHeader = parseKnownUserAgent(dashscopeUa);
    if (fromHeader) return { name: fromHeader.name, version: explicitVersion || fromHeader.version };
  }
  // 3) Known AI clients / SDKs in User-Agent. This comes before `originator`
  // because wrappers (for example WorkBuddy embedding a Codex runtime) may
  // forward originator: codex_cli_rs while their own User-Agent identifies
  // the actual application the user is running.
  if (knownUserAgent) return { name: knownUserAgent.name, version: explicitVersion || knownUserAgent.version };
  // 4) A non-generic application User-Agent that is not in our preset list
  // is still the real application. Do this before Stainless SDK headers so a
  // custom agent using OpenAI/Anthropic SDKs is not mislabelled as the SDK.
  const application = applicationUserAgentIdentity(ua);
  if (application) return { name: application.name, version: explicitVersion || application.version };
  // 5) Codex/other CLI originator header: "codex_cli_rs/0.42.0".
  const originator = meta.originator;
  if (originator) {
    const parsed = parseProductVersion(originator);
    const mapped = parseKnownUserAgent(originator);
    if (mapped) return { name: mapped.name, version: explicitVersion || mapped.version };
    if (parsed.name) return { name: parsed.name.slice(0, 100), version: explicitVersion || parsed.version };
  }
  // 6) Browser User-Agent (including Electron applications that identify
  // themselves by name later in the UA string, such as Antigravity/Cursor).
  const browser = browserIdentity(ua);
  if (browser) return browser;
  // 7) Stainless-generated SDK headers are only used when the User-Agent is a
  // plain runtime/library name (for example "node" or "undici"). That keeps
  // the SDK attribution useful without hiding a real application UA.
  if (meta['x-stainless-lang'] || meta['x-stainless-package-version']) {
    const lang = meta['x-stainless-lang'] || meta['x-stainless-runtime'] || '';
    const sdk = /\banthropic\b/i.test(`${ua} ${meta['x-stainless-package-version'] || ''}`) ? 'Anthropic SDK' : /\bopenai\b/i.test(ua) ? 'OpenAI SDK' : 'Stainless SDK';
    return { name: `${sdk}${lang ? ` (${lang})` : ''}`.slice(0, 100), version: explicitVersion || meta['x-stainless-package-version'] || parseProductVersion(ua).version };
  }
  // 8) Generic transport/product token, e.g. "curl/8.0" or "node/22".
  if (ua) {
    const parsed = parseProductVersion(ua);
    if (parsed.name) return { name: parsed.name.slice(0, 100), version: explicitVersion || parsed.version };
  }
  return { name: '未知客户端', version: null };
}

function parseKnownUserAgent(value: string): { name: string; version: string | null } | null {
  for (const pattern of UA_PATTERNS) {
    const match = pattern.re.exec(value);
    if (match) {
      // Read the version from the matched product onward, not from the first
      // version-like token in the whole UA (Electron UAs often start with
      // "Mozilla/5.0" before the actual product name).
      const ver = /[\/ @]([0-9][A-Za-z0-9_.+-]*)/.exec(value.slice(match.index));
      return { name: pattern.name, version: ver?.[1] ?? null };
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
