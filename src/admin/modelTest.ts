import { randomUUID } from 'node:crypto';
import { buildUpstreamAuth } from '../providers/auth.js';
import { redactSecrets } from '../protocols/errors.js';
import type { RouterState } from '../providers/router.js';

const TEST_MAX_OUTPUT_TOKENS = 16;
function endpoint(baseUrl: string, protocol: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (protocol === 'anthropic') return base.endsWith('/messages') ? base : `${base}/messages`;
  if (protocol === 'openai-responses') return base.endsWith('/responses') ? base : `${base}/responses`;
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

export interface ModelTestResult {
  ok: boolean;
  model: string;
  providerId: string | null;
  providerName: string | null;
  latencyMs: number;
  statusCode: number | null;
  error: string | null;
}

/**
 * Minimal non-streaming ping: one tiny user message and a small output cap.
 * It only verifies connectivity and measures latency; no tools, history,
 * streaming, or content parsing. Upstream usage is tiny but not zero.
 */
export async function testModelConnectivity(router: RouterState, model: string, fetchImpl: typeof fetch = fetch): Promise<ModelTestResult> {
  const route = router.resolveModel(model);
  if (!route || route.candidates.length === 0) {
    return { ok: false, model, providerId: null, providerName: null, latencyMs: 0, statusCode: 404, error: '模型未启用或没有就绪的服务商。' };
  }
  let last: ModelTestResult = { ok: false, model, providerId: null, providerName: null, latencyMs: 0, statusCode: null, error: '没有可用上游。' };
  for (const candidate of route.candidates) {
    const provider = candidate.provider;
    const protocol = provider.protocol!;
    const started = Date.now();
    const base: ModelTestResult = { ok: false, model, providerId: provider.id, providerName: provider.name, latencyMs: 0, statusCode: null, error: null };
    try {
      const auth = await buildUpstreamAuth({ id: provider.id, protocol, authStyle: provider.authStyle, custom: provider.custom, credentials: provider.credentials }, fetchImpl);
      const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', ...auth.headers, ...provider.headers };
      if (protocol === 'anthropic' && !headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
      if (provider.id === 'github-copilot') {
        headers['copilot-integration-id'] ??= 'vscode-chat';
        headers['editor-version'] ??= 'vscode/1.100.0';
        headers['editor-plugin-version'] ??= 'copilot-chat/0.26.0';
      }
      if (provider.id === 'commandcode' && !headers['commandcode-session-id']) headers['commandcode-session-id'] = randomUUID();
      if ((provider.id === 'opencode' || provider.id === 'opencode-go') && !headers['x-opencode-session']) headers['x-opencode-session'] = randomUUID();
      const defaults = provider.defaultParams && typeof provider.defaultParams === 'object' ? structuredClone(provider.defaultParams) : {};
      const prompt = [{ role: 'user', content: 'ping' }];
      const ping = protocol === 'anthropic'
        ? { ...defaults, model: candidate.model.upstreamId, messages: prompt, max_tokens: TEST_MAX_OUTPUT_TOKENS, stream: false }
        : protocol === 'openai-responses'
          ? { ...defaults, model: candidate.model.upstreamId, input: 'ping', max_output_tokens: TEST_MAX_OUTPUT_TOKENS, stream: false }
          : { ...defaults, model: candidate.model.upstreamId, messages: prompt, [provider.maxTokensField]: TEST_MAX_OUTPUT_TOKENS, stream: false };
      const timeoutMs = Math.min(provider.timeoutMs ?? router.config.settings.requestTimeoutMs, 30_000);
      const response = await fetchImpl(endpoint(provider.baseUrl!, protocol), { method: 'POST', headers, body: JSON.stringify(ping), signal: AbortSignal.timeout(timeoutMs) });
      const text = await response.text();
      const latencyMs = Date.now() - started;
      if (response.ok) return { ...base, ok: true, latencyMs, statusCode: response.status };
      let detail = '';
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.error?.message || parsed?.message || parsed?.error?.code || '';
      } catch { detail = text.slice(0, 240); }
      last = { ...base, latencyMs, statusCode: response.status, error: redactSecrets(detail || `上游返回 HTTP ${response.status}`) };
    } catch (error) {
      const name = (error as Error)?.name;
      last = { ...base, latencyMs: Date.now() - started, error: name === 'TimeoutError' || name === 'AbortError' ? '请求超时' : `连接失败：${redactSecrets((error as Error)?.message || String(error))}` };
    }
  }
  return last;
}
