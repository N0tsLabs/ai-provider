export const ADMIN_STORAGE_KEY = 'ai_gateway_admin_key_session';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface ApiOptions {
  method?: string;
  body?: unknown;
  keyOverride?: string;
  signal?: AbortSignal;
}

export async function api<T = any>(path: string, options: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const key = options.keyOverride ?? sessionStorage.getItem(ADMIN_STORAGE_KEY) ?? '';
  if (key) headers['x-admin-key'] = key;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(path, { method: options.method ?? 'GET', headers, body, signal: options.signal, cache: 'no-store' });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error;
    throw new ApiError(`无法连接网关：${(error as Error)?.message || String(error)}`, 0);
  }
  const text = await response.text();
  let data: any = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (response.status === 401) {
    window.dispatchEvent(new CustomEvent('gateway-unauthorized'));
    throw new ApiError(data?.error?.message || '管理密钥无效或已失效，请重新输入。', 401);
  }
  if (!response.ok) {
    const message = data?.error?.message || (typeof data?.error === 'string' ? data.error : data?.error?.type) || `HTTP ${response.status}`;
    throw new ApiError(message, response.status);
  }
  return data as T;
}
