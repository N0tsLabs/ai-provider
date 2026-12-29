export type ErrorProtocol = 'openai' | 'anthropic';

export class GatewayError extends Error {
  readonly status: number;
  readonly type: string;
  readonly code: string;
  readonly param: string | null;
  constructor(message: string, status: number, type: string, code: string, param: string | null = null) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.type = type;
    this.code = code;
    this.param = param;
  }
}

export interface NormalizedError {
  status: number;
  type: string;
  code: string;
  message: string;
}

const OPENAI_ALLOWED = new Set(['invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error', 'rate_limit_error', 'server_error']);
const ANTHROPIC_ALLOWED = new Set(['invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error', 'rate_limit_error', 'api_error', 'overloaded_error', 'request_too_large']);

export function redactSecrets(message: string): string {
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{6,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xai|gsk|nvapi|oc_sk)[-_][A-Za-z0-9_-]{8,}/gi, '[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[redacted]')
    .slice(0, 800);
}

export function errorTypeFor(protocol: ErrorProtocol, status: number, upstreamType?: string, modelNotFound = false): string {
  const lower = (upstreamType ?? '').toLowerCase();
  if (protocol === 'anthropic') {
    if (ANTHROPIC_ALLOWED.has(lower) && lower !== 'api_error') {
      if (status === 429 && lower === 'invalid_request_error') return 'rate_limit_error';
      return lower;
    }
    if (status === 400) return 'invalid_request_error';
    if (status === 401) return 'authentication_error';
    if (status === 403) return 'permission_error';
    if (status === 404) return modelNotFound ? 'not_found_error' : 'not_found_error';
    if (status === 413) return 'request_too_large';
    if (status === 429) return 'rate_limit_error';
    if (status === 529) return 'overloaded_error';
    if (status >= 500) return 'api_error';
    return 'invalid_request_error';
  }
  if (OPENAI_ALLOWED.has(lower)) {
    if (lower === 'rate_limit_error' && status === 429) return 'rate_limit_error';
    return lower;
  }
  if (status === 400 || status === 422) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

const DEFAULT_CODES: Record<number, string> = {
  400: 'invalid_request',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found',
  408: 'request_timeout',
  413: 'request_too_large',
  422: 'invalid_request',
  429: 'rate_limit_exceeded',
  500: 'internal_error',
  502: 'upstream_error',
  503: 'service_unavailable',
  504: 'upstream_timeout',
  529: 'overloaded',
};

export function errorCodeFor(status: number, upstreamCode?: string, fallback?: string): string {
  const code = upstreamCode?.trim();
  if (code && /^[A-Za-z0-9_.:-]{1,100}$/.test(code)) return code;
  if (fallback) return fallback;
  return DEFAULT_CODES[status] ?? 'request_failed';
}

export function errorMessageFor(status: number): string {
  switch (status) {
    case 400: return 'Invalid request';
    case 401: return 'Authentication failed';
    case 403: return 'Permission denied';
    case 404: return 'The requested resource was not found';
    case 408: return 'The request timed out';
    case 413: return 'The request is too large';
    case 429: return 'Rate limit exceeded';
    case 500: return 'Internal server error';
    case 502: return 'The upstream provider is unavailable';
    case 503: return 'The service is temporarily unavailable';
    case 504: return 'The upstream provider timed out';
    case 529: return 'The upstream provider is overloaded';
    default: return status >= 500 ? 'The upstream provider failed' : 'The request failed';
  }
}

export function errorEnvelope(protocol: ErrorProtocol, error: NormalizedError): Record<string, unknown> {
  const type = errorTypeFor(protocol, error.status, error.type);
  if (protocol === 'anthropic') {
    return { type: 'error', error: { type, message: error.message } };
  }
  return {
    error: {
      message: error.message,
      type,
      param: null,
      code: error.code,
    },
  };
}

export function gatewayError(
  protocol: ErrorProtocol,
  status: number,
  message?: string,
  options: { code?: string; errorType?: string } = {},
): { statusCode: number; body: Record<string, unknown>; normalized: NormalizedError } {
  const normalized: NormalizedError = {
    status,
    message: redactSecrets(message ?? errorMessageFor(status)),
    type: options.errorType ?? errorTypeFor(protocol, status),
    code: errorCodeFor(status, options.code),
  };
  return { statusCode: status, body: errorEnvelope(protocol, normalized), normalized };
}

/**
 * Parse an upstream error body without ever forwarding it verbatim. Only the
 * message/type/code are retained, then sanitized and re-wrapped in the client
 * protocol's envelope.
 */
export function parseUpstreamError(status: number, text: string, upstreamProtocol: 'openai' | 'anthropic' | 'openai-responses'): NormalizedError {
  let message: string | undefined;
  let type: string | undefined;
  let code: string | undefined;
  const trimmed = text.trim();
  if (trimmed) {
    try {
      const raw: unknown = JSON.parse(trimmed);
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>;
        if (typeof obj.error === 'string') {
          message = obj.error;
        } else if (obj.error && typeof obj.error === 'object') {
          const err = obj.error as Record<string, unknown>;
          if (typeof err.message === 'string') message = err.message;
          if (typeof err.type === 'string') type = err.type;
          if (typeof err.code === 'string' || typeof err.code === 'number') code = String(err.code);
        } else {
          if (typeof obj.message === 'string') message = obj.message;
          if (typeof obj.type === 'string' && obj.type !== 'error') type = obj.type;
          if (typeof obj.code === 'string' || typeof obj.code === 'number') code = String(obj.code);
        }
      }
    } catch {
      // Plain-text upstream errors are common behind proxies; use a bounded snippet.
      if (!/^\s*<(!doctype|html)/i.test(trimmed)) message = trimmed.replace(/\s+/g, ' ').slice(0, 500);
    }
  }
  return {
    status,
    type: type ?? errorTypeFor(upstreamProtocol === 'anthropic' ? 'anthropic' : 'openai', status),
    code: errorCodeFor(status, code),
    message: redactSecrets(message ?? errorMessageFor(status)),
  };
}

export function clientProtocolToFamily(protocol: 'openai-chat' | 'openai-responses' | 'anthropic'): ErrorProtocol {
  return protocol === 'anthropic' ? 'anthropic' : 'openai';
}
