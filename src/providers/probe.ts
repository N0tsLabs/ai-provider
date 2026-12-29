import type { CatalogSnapshot, UpstreamProtocol } from '../types.js';
import { BUILTIN, type RouterState } from './router.js';
import { redactSecrets } from '../protocols/errors.js';

export interface ProbeInput {
  mode?: 'known' | 'custom';
  providerId?: string;
  savedProviderId?: string;
  apiKey?: string;
  baseUrl?: string;
  protocol?: string;
}
export interface ProbedModel { id: string; name: string; known?: boolean }

function safeError(status: number, text: string): string {
  let message = '';
  try {
    const raw: any = JSON.parse(text);
    message = raw?.error?.message || raw?.message || raw?.msg || '';
  } catch { /* HTML proxy pages are intentionally not reflected */ }
  return redactSecrets(message ? `HTTP ${status}: ${message}` : `HTTP ${status}`).slice(0, 360);
}

/**
 * Read-only connectivity check: GET <upstream>/models with the supplied or
 * already-saved credential. Used by the simple Add Provider dialog. Never
 * echoes the upstream key and never forwards models.dev metadata as a list.
 */
export async function probeUpstreamModels(input: ProbeInput, router: RouterState, catalog: CatalogSnapshot, fetchImpl: typeof fetch = fetch): Promise<{ models: ProbedModel[] }> {
  const mode = input.mode === 'custom' ? 'custom' : 'known';
  const saved = input.savedProviderId ? router.providers.get(input.savedProviderId) : undefined;
  let protocol: UpstreamProtocol | undefined;
  let baseUrl: string | undefined;
  let key = (input.apiKey || '').trim();
  let headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'ai-provider-gateway/0.1 (provider-test)' };
  if (mode === 'custom') {
    protocol = (input.protocol || 'openai') as UpstreamProtocol;
    if (!['openai', 'anthropic', 'openai-responses'].includes(protocol)) throw new Error('请选择有效的上游协议');
    baseUrl = (input.baseUrl || saved?.baseUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) throw new Error('请填写上游 Base URL');
    let parsed: URL;
    try { parsed = new URL(baseUrl); } catch { throw new Error('Base URL 格式不正确'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Base URL 只支持 http:// 或 https://');
    if (!key && saved) key = saved.credentials.apiKey || saved.credentials.accessToken || '';
    if (key) {
      if (protocol === 'anthropic') headers['x-api-key'] = key; else headers.Authorization = `Bearer ${key}`;
    }
    if (protocol === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  } else {
    const id = (input.providerId || input.savedProviderId || '').trim();
    if (!id) throw new Error('请选择一个服务商');
    const cp = catalog.providers[id];
    if (!cp) throw new Error(`没有找到服务商「${id}」的接入配置`);
    if (saved && saved.id === id) {
      protocol = saved.protocol ?? undefined;
      baseUrl = saved.baseUrl ?? undefined;
      if (!key) key = saved.credentials.apiKey || saved.credentials.accessToken || '';
    } else {
      protocol = cp.defaultProtocol ?? (cp.apiHint ? 'openai' : undefined) ?? BUILTIN[id]?.protocol;
      baseUrl = (protocol ? cp.defaultBaseUrls[protocol] : undefined) || (protocol === 'openai' ? cp.apiHint : undefined) || BUILTIN[id]?.baseUrl;
    }
    if (!protocol || !baseUrl) throw new Error('该服务商没有默认 API 端点，请改用「完全自定义」填写 Base URL 与协议');
    if (!key) throw new Error('请填写 API Key 后再测试');
    if (protocol === 'anthropic') {
      if (key.startsWith('sk-ant-oat')) {
        headers.Authorization = `Bearer ${key}`;
        headers['anthropic-beta'] = 'oauth-2025-04-20';
      } else headers['x-api-key'] = key;
      headers['anthropic-version'] = '2023-06-01';
    } else headers.Authorization = `Bearer ${key}`;
  }
  const modelsUrl = /\/models\/?$/.test(baseUrl!) ? baseUrl! : `${baseUrl}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref?.();
  try {
    let response: Response;
    try { response = await fetchImpl(modelsUrl, { headers, signal: controller.signal }); }
    catch (error) {
      if ((error as Error).name === 'AbortError') throw new Error('连接上游超时（15 秒），请检查 Base URL 或网络');
      throw new Error(`无法连接上游：${redactSecrets((error as Error).message || String(error)).slice(0, 200)}`);
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`上游返回 ${safeError(response.status, text)}`);
    let raw: any;
    try { raw = JSON.parse(text); } catch { throw new Error('上游 /models 返回的不是 JSON，请确认 Base URL 与协议'); }
    const list: any[] = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.models) ? raw.models : Array.isArray(raw) ? raw : [];
    const seen = new Set<string>();
    const models: ProbedModel[] = [];
    for (const item of list) {
      const id = typeof item === 'string' ? item : typeof item?.id === 'string' ? item.id : typeof item?.name === 'string' ? item.name : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({ id, name: typeof item?.display_name === 'string' ? item.display_name : typeof item?.name === 'string' && typeof item?.id === 'string' ? item.name : id });
    }
    if (models.length === 0) throw new Error('上游连接成功，但 /models 没有返回任何模型');
    if (mode === 'known') {
      const catalogModels = catalog.providers[input.providerId || input.savedProviderId || '']?.models || {};
      for (const model of models) model.known = Object.prototype.hasOwnProperty.call(catalogModels, model.id);
    }
    return { models };
  } finally { clearTimeout(timer); }
}
