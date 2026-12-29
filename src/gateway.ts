import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { extractClientIdentity, type ClientIdentity } from './providers/clientIdentity.js';
import type { ClientProtocol, CostResult, ParsedConfig, UpstreamProtocol, Usage } from './types.js';
import { ConfigManager } from './config/config.js';
import { CatalogManager } from './catalog/modelsdev.js';
import { emptyUsage, estimateCost, hasUsage } from './catalog/pricing.js';
import { buildRouter, type Candidate, type ProviderRuntime, type ResolvedRoute, type RouterState } from './providers/router.js';
import { buildUpstreamAuth, CredentialError } from './providers/auth.js';
import {
  buildAnthropicRequest,
  buildOpenAIChatRequest,
  buildResponsesRequest,
  parseAnthropicRequest,
  parseOpenAIChatRequest,
  parseResponsesRequest,
} from './protocols/requests.js';
import type { IRFinalResponse, IRRequest, IRStreamEvent, StopReason, StreamEncoder } from './protocols/ir.js';
import { TranslationError, randomId } from './protocols/ir.js';
import {
  encodeAnthropicResponse,
  encodeOpenAIChatResponse,
  encodeResponsesResponse,
  extractNativeUsage,
  parseAnthropicResponse,
  parseOpenAIChatResponse,
  parseResponsesResponse,
} from './protocols/responses.js';
import { mergeUsage, normalizeAnthropicUsage, normalizeOpenAIChatUsage, normalizeResponsesUsage } from './protocols/usage.js';
import { createEncoder, parseUpstreamStream } from './protocols/streams.js';
import { SSEDecoder, frame as sseFrame, parseEventJson, sseFrames, type SSEDataEvent } from './protocols/sse.js';
import {
  errorEnvelope,
  errorMessageFor,
  errorTypeFor,
  GatewayError,
  parseUpstreamError,
  redactSecrets,
  type ErrorProtocol,
  type NormalizedError,
} from './protocols/errors.js';
import { GatewayDatabase, type AttemptInput, type RequestLogInput } from './storage/database.js';

type Obj = Record<string, unknown>;
function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface InferenceRouteOptions {
  clientProtocol: ClientProtocol;
  pinnedProvider?: string;
  surface: 'gateway' | 'provider';
}

interface CooldownEntry {
  until: number;
  reason: string;
}

interface ObservationState {
  usage: Usage;
  visible: boolean;
  finished: boolean;
  error?: { message: string; errorType?: string; code?: string };
}

function errorTypeToClient(protocol: ErrorProtocol, status: number, type?: string): string {
  return errorTypeFor(protocol, status, type);
}

function normalizedError(status: number, message: string, type: string, code: string): NormalizedError {
  return { status, message: redactSecrets(message), type, code };
}

function endpointUrl(baseUrl: string, protocol: UpstreamProtocol): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (protocol === 'anthropic') return base.endsWith('/messages') ? base : `${base}/messages`;
  if (protocol === 'openai-responses') return base.endsWith('/responses') ? base : `${base}/responses`;
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function mergeHeaders(...lists: Array<Record<string, string> | undefined>): Record<string, string> {
  const result: Record<string, string> = {};
  const canonical = new Map<string, string>();
  for (const list of lists) {
    if (!list) continue;
    for (const [key, value] of Object.entries(list)) {
      if (typeof value !== 'string') continue;
      const lower = key.toLowerCase();
      const existing = canonical.get(lower);
      if (existing) delete result[existing];
      canonical.set(lower, lower);
      result[lower] = value;
    }
  }
  return result;
}

function appendHeaderToken(headers: Record<string, string>, name: string, token: string | undefined): void {
  if (!token) return;
  const key = name.toLowerCase();
  const existing = headers[key];
  if (!existing) {
    headers[key] = token;
    return;
  }
  const values = existing.split(',').map((x) => x.trim()).filter(Boolean);
  for (const part of token.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (!values.includes(part)) values.push(part);
  }
  headers[key] = values.join(',');
}

function observeNativeEvent(protocol: UpstreamProtocol, evt: SSEDataEvent, state: ObservationState): void {
  if (!evt.data || evt.data.trim() === '[DONE]') {
    if (evt.data.trim() === '[DONE]') state.finished = true;
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(evt.data);
  } catch {
    return; // Heartbeats/comments are harmless for observation.
  }
  if (!isObj(raw)) return;
  if (protocol === 'openai') {
    if (raw.error) {
      const err = isObj(raw.error) ? raw.error : {};
      state.error = {
        message: typeof err.message === 'string' ? err.message : 'Upstream stream error',
        errorType: typeof err.type === 'string' ? err.type : undefined,
        code: typeof err.code === 'string' ? err.code : undefined,
      };
      return;
    }
    const usage = normalizeOpenAIChatUsage(raw.usage);
    if (hasUsage(usage)) state.usage = mergeUsage(state.usage, usage);
    const choices = Array.isArray(raw.choices) ? raw.choices : [];
    const choice = isObj(choices[0]) ? choices[0] : null;
    if (!choice) return;
    const delta = isObj(choice.delta) ? choice.delta : {};
    const hasText = typeof delta.content === 'string' && delta.content.length > 0;
    const hasReasoning = (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0)
      || (typeof delta.reasoning === 'string' && delta.reasoning.length > 0);
    let hasTool = false;
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      if (!isObj(call)) continue;
      const fn = isObj(call.function) ? call.function : {};
      if ((typeof fn.name === 'string' && fn.name.length > 0) || (typeof fn.arguments === 'string' && fn.arguments.length > 0)) hasTool = true;
    }
    if (hasText || hasReasoning || hasTool) state.visible = true;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) state.finished = true;
  } else if (protocol === 'anthropic') {
    const type = typeof raw.type === 'string' ? raw.type : evt.event;
    if (type === 'message_start' && isObj(raw.message)) {
      const usage = normalizeAnthropicUsage(raw.message.usage);
      if (hasUsage(usage)) state.usage = mergeUsage(state.usage, usage);
    } else if (type === 'content_block_delta' && isObj(raw.delta)) {
      const d = raw.delta;
      if ((d.type === 'text_delta' && typeof d.text === 'string' && d.text.length > 0)
        || (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking.length > 0)
        || (d.type === 'input_json_delta' && typeof d.partial_json === 'string' && d.partial_json.length > 0)) {
        state.visible = true;
      }
    } else if (type === 'content_block_start' && isObj(raw.content_block)) {
      const block = raw.content_block;
      if ((block.type === 'tool_use' && typeof block.name === 'string' && block.name.length > 0)
        || (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
        || (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0)) {
        state.visible = true;
      }
    } else if (type === 'message_delta') {
      const usage = normalizeAnthropicUsage(raw.usage);
      if (hasUsage(usage)) state.usage = mergeUsage(state.usage, usage);
      if (isObj(raw.delta) && typeof raw.delta.stop_reason === 'string' && raw.delta.stop_reason) state.finished = true;
    } else if (type === 'message_stop') {
      state.finished = true;
    } else if (type === 'error') {
      const err = isObj(raw.error) ? raw.error : {};
      state.error = {
        message: typeof err.message === 'string' ? err.message : 'Anthropic upstream stream error',
        errorType: typeof err.type === 'string' ? err.type : 'api_error',
        code: typeof err.type === 'string' ? err.type : 'api_error',
      };
    }
  } else {
    const type = typeof raw.type === 'string' ? raw.type : evt.event ?? '';
    if (type === 'response.output_text.delta' || type === 'response.refusal.delta'
      || (type.includes('reasoning') && type.endsWith('.delta'))) {
      if (typeof raw.delta === 'string' && raw.delta.length > 0) state.visible = true;
    } else if (type === 'response.output_item.added' && isObj(raw.item) && raw.item.type === 'function_call') {
      if (typeof raw.item.name === 'string' && raw.item.name.length > 0) state.visible = true;
    } else if (type === 'response.function_call_arguments.delta') {
      if (typeof raw.delta === 'string' && raw.delta.length > 0) state.visible = true;
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      const response = isObj(raw.response) ? raw.response : {};
      const usage = normalizeResponsesUsage(response.usage);
      if (hasUsage(usage)) state.usage = mergeUsage(state.usage, usage);
      state.finished = true;
    } else if (type === 'response.failed') {
      const response = isObj(raw.response) ? raw.response : {};
      const err = isObj(response.error) ? response.error : {};
      state.error = {
        message: typeof err.message === 'string' ? err.message : 'Responses stream failed',
        errorType: 'server_error',
        code: typeof err.code === 'string' ? err.code : 'response_failed',
      };
    } else if (type === 'error') {
      state.error = {
        message: typeof raw.message === 'string' ? raw.message : 'Responses stream error',
        errorType: 'server_error',
        code: typeof raw.code === 'string' ? raw.code : 'upstream_error',
      };
    }
  }
}

function nativeStreamErrorFrame(protocol: UpstreamProtocol, message: string, errorType: string, code: string): string {
  if (protocol === 'anthropic') {
    return sseFrame('error', { type: 'error', error: { type: errorType === 'overloaded_error' ? 'overloaded_error' : 'api_error', message } });
  }
  if (protocol === 'openai-responses') {
    return sseFrame('error', { type: 'error', sequence_number: 0, code, message, param: null });
  }
  return `${sseFrame(undefined, { error: { message, type: errorType || 'server_error', code: code || 'upstream_stream_error', param: null } })}${sseFrame(undefined, '[DONE]')}`;
}

function finalCost(usage: Usage | null | undefined, pricing: Candidate['model']['pricing']): CostResult {
  const estimate = estimateCost(usage, pricing);
  if (estimate.pricingStatus === 'unpriced' && usage?.reportedCostUsd !== null && usage?.reportedCostUsd !== undefined) {
    return {
      costUsd: usage.reportedCostUsd,
      pricingStatus: 'upstream_reported',
      inputCostUsd: null,
      outputCostUsd: null,
      cacheReadCostUsd: null,
      cacheWriteCostUsd: null,
    };
  }
  return estimate;
}

function safeMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

export class GatewayService {
  private readonly cooldowns = new Map<string, CooldownEntry>();
  private readonly configManager: ConfigManager;
  private readonly catalog: CatalogManager;
  private readonly db: GatewayDatabase;
  private readonly getRouter: () => RouterState;
  private readonly fetchImpl: typeof fetch;
  private readonly random: () => number;

  constructor(deps: {
    configManager: ConfigManager;
    catalog: CatalogManager;
    db: GatewayDatabase;
    getRouter: () => RouterState;
    fetchImpl?: typeof fetch;
    random?: () => number;
  }) {
    this.configManager = deps.configManager;
    this.catalog = deps.catalog;
    this.db = deps.db;
    this.getRouter = deps.getRouter;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.random = deps.random ?? Math.random;
  }

  getCooldowns(): Record<string, { until: string; reason: string }> {
    const now = Date.now();
    const out: Record<string, { until: string; reason: string }> = {};
    for (const [provider, entry] of this.cooldowns) {
      if (entry.until > now) out[provider] = { until: new Date(entry.until).toISOString(), reason: entry.reason };
      else this.cooldowns.delete(provider);
    }
    return out;
  }

  clearCooldowns(): void {
    this.cooldowns.clear();
  }

  private markCooldown(providerId: string, status: number | null, reason: string): void {
    const duration = status === 429 ? 30_000 : status === null ? 10_000 : status >= 500 ? 15_000 : 30_000;
    this.cooldowns.set(providerId, { until: Date.now() + duration, reason });
  }

  private orderedCandidates(route: ResolvedRoute): Candidate[] {
    const now = Date.now();
    const cool = (candidate: Candidate): boolean => (this.cooldowns.get(candidate.provider.id)?.until ?? 0) > now;
    const healthy = route.candidates.filter((candidate) => !cool(candidate));
    const usable = healthy.length > 0 ? healthy : route.candidates;
    const groups = new Map<number, Candidate[]>();
    for (const candidate of usable) {
      const list = groups.get(candidate.provider.priority) ?? [];
      list.push(candidate);
      groups.set(candidate.provider.priority, list);
    }
    const ordered: Candidate[] = [];
    for (const priority of [...groups.keys()].sort((a, b) => b - a)) {
      const pool = [...(groups.get(priority) ?? [])];
      // Weighted random selection without replacement inside one priority tier.
      while (pool.length > 0) {
        const total = pool.reduce((sum, candidate) => sum + candidate.provider.weight, 0);
        let target = this.random() * total;
        let chosen = pool.length - 1;
        for (let i = 0; i < pool.length; i++) {
          target -= pool[i]!.provider.weight;
          if (target < 0) {
            chosen = i;
            break;
          }
        }
        ordered.push(pool.splice(chosen, 1)[0]!);
      }
    }
    return ordered;
  }

  private logRejected(input: {
    requestId: string;
    started: number;
    protocol: ClientProtocol;
    surface: string;
    requestedModel: string;
    stream: boolean;
    error: NormalizedError;
    aliasUsed?: string | null;
    clientInfo?: ClientIdentity;
  }): void {
    const now = Date.now();
    const log: RequestLogInput = {
      requestId: input.requestId,
      ts: input.started,
      completedAt: now,
      clientProtocol: input.protocol,
      surface: input.surface,
      providerId: null,
      providerName: null,
      resolvedModel: null,
      upstreamProtocol: null,
      requestedModel: input.requestedModel,
      stream: input.stream,
      statusCode: input.error.status,
      outcome: 'error',
      errorType: errorTypeToClient(input.protocol === 'anthropic' ? 'anthropic' : 'openai', input.error.status, input.error.type),
      errorCode: input.error.code,
      errorMessage: input.error.message,
      latencyMs: now - input.started,
      ttftMs: null,
      usage: null,
      costUsd: null,
      pricingStatus: 'no_usage',
      attempts: [],
      aliasUsed: input.aliasUsed ?? null,
      ...(input.clientInfo ? {
        clientName: input.clientInfo.name,
        clientVersion: input.clientInfo.version,
        userAgent: input.clientInfo.userAgent,
        clientIp: input.clientInfo.ip,
        clientMeta: input.clientInfo.meta,
      } : {}),
    };
    try {
      this.db.recordRequest(log);
    } catch {
      // Logging must never break or replace the real protocol response.
    }
  }

  private sendError(reply: FastifyReply, requestId: string, family: ErrorProtocol, error: NormalizedError): void {
    const type = errorTypeFor(family, error.status, error.type);
    reply.header('x-request-id', requestId);
    reply.code(error.status).type('application/json').send(errorEnvelope(family, { ...error, type }));
  }

  async handleInference(request: FastifyRequest, reply: FastifyReply, options: InferenceRouteOptions): Promise<void> {
    const started = Date.now();
    const requestId = `req_${randomUUID()}`;
    const family: ErrorProtocol = options.clientProtocol === 'anthropic' ? 'anthropic' : 'openai';
    const clientInfo = extractClientIdentity(request.headers, request.ip || request.socket?.remoteAddress || null);
    const settings = this.configManager.getConfig().settings;
    const rawBody = request.body;
    if (!isObj(rawBody)) {
      const error = normalizedError(400, 'Request body must be a JSON object', errorTypeFor(family, 400), 'invalid_request');
      this.logRejected({ requestId, started, protocol: options.clientProtocol, surface: options.surface, requestedModel: '', stream: false, error, clientInfo });
      this.sendError(reply, requestId, family, error);
      return;
    }
    const requestedModel = typeof rawBody.model === 'string' ? rawBody.model.trim() : '';
    const stream = rawBody.stream === true;
    if (!requestedModel) {
      const error = normalizedError(400, 'model is required', errorTypeFor(family, 400), 'invalid_request');
      this.logRejected({ requestId, started, protocol: options.clientProtocol, surface: options.surface, requestedModel: '', stream, error, clientInfo });
      this.sendError(reply, requestId, family, error);
      return;
    }
    const router = this.getRouter();
    const route = router.resolveModel(requestedModel, options.pinnedProvider);
    if (!route) {
      const detail = options.pinnedProvider
        ? `Model "${requestedModel}" is not enabled on provider "${options.pinnedProvider}" or that provider is not ready`
        : `Model "${requestedModel}" is not enabled on any ready provider`;
      const error = normalizedError(404, detail, errorTypeFor(family, 404), 'model_not_found');
      this.logRejected({ requestId, started, protocol: options.clientProtocol, surface: options.surface, requestedModel, stream, error, clientInfo });
      this.sendError(reply, requestId, family, error);
      return;
    }

    const candidates = this.orderedCandidates(route);
    let ir: IRRequest | null = null;
    let irError: NormalizedError | null = null;
    const attempts: AttemptInput[] = [];
    let lastError: NormalizedError | null = null;
    let lastCandidate: Candidate | null = null;

    // A client can disconnect while we are waiting on an upstream. Abort the
    // upstream request instead of continuing to consume (and potentially bill).
    let clientClosed = false;
    let completed = false;
    const onClientClose = (): void => {
      if (!completed && !reply.raw.writableEnded) clientClosed = true;
    };
    reply.raw.on('close', onClientClose);

    try {
      for (const candidate of candidates) {
        if (clientClosed) break;
        lastCandidate = candidate;
        const provider = candidate.provider;
        const upstreamProtocol = provider.protocol!;
        const native = (options.clientProtocol === 'openai-chat' && upstreamProtocol === 'openai')
          || (options.clientProtocol === 'openai-responses' && upstreamProtocol === 'openai-responses')
          || (options.clientProtocol === 'anthropic' && upstreamProtocol === 'anthropic');
        const attemptStart = Date.now();
        let headers: Record<string, string>;
        let upstreamBody: Obj;
        try {
          const auth = await buildUpstreamAuth({
            id: provider.id,
            protocol: upstreamProtocol,
            authStyle: provider.authStyle,
            custom: provider.custom,
            credentials: provider.credentials,
          }, this.fetchImpl);
          headers = mergeHeaders(
            { 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json' },
            auth.headers,
            provider.headers,
          );
          const rawHeaders = request.headers;
          if (upstreamProtocol === 'anthropic') {
            if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
            const incomingBeta = rawHeaders['anthropic-beta'];
            if (typeof incomingBeta === 'string') appendHeaderToken(headers, 'anthropic-beta', incomingBeta);
          }
          if (provider.id === 'github-copilot') {
            if (!headers['copilot-integration-id']) headers['copilot-integration-id'] = 'vscode-chat';
            if (!headers['editor-version']) headers['editor-version'] = 'vscode/1.100.0';
            if (!headers['editor-plugin-version']) headers['editor-plugin-version'] = 'copilot-chat/0.26.0';
          }
          if (provider.id === 'commandcode') {
            const incomingSession = rawHeaders['commandcode-session-id'] ?? rawHeaders['x-session-id'];
            if (!headers['commandcode-session-id']) headers['commandcode-session-id'] = typeof incomingSession === 'string' ? incomingSession.slice(0, 256) : randomUUID();
          }
          if (provider.id === 'opencode' || provider.id === 'opencode-go') {
            const incomingSession = rawHeaders['x-opencode-session'] ?? rawHeaders['x-session-id'];
            if (!headers['x-opencode-session']) headers['x-opencode-session'] = typeof incomingSession === 'string' ? incomingSession : randomUUID();
          }
          const defaults = isObj(provider.defaultParams) ? structuredClone(provider.defaultParams) : {};
          if (native) {
            const body: Obj = { ...defaults, ...structuredClone(rawBody), model: candidate.model.upstreamId };
            if (upstreamProtocol === 'openai' && stream && provider.injectStreamUsage) {
              const existing = isObj(body.stream_options) ? body.stream_options : {};
              body.stream_options = { ...existing, include_usage: true };
            }
            upstreamBody = body;
          } else {
            if (irError) break;
            if (!ir) {
              try {
                if (options.clientProtocol === 'openai-chat') ir = parseOpenAIChatRequest(rawBody, requestedModel);
                else if (options.clientProtocol === 'anthropic') ir = parseAnthropicRequest(rawBody, requestedModel);
                else ir = parseResponsesRequest(rawBody, requestedModel);
              } catch (error) {
                if (error instanceof TranslationError) {
                  irError = normalizedError(error.status, error.message, errorTypeFor(family, error.status), error.code);
                } else {
                  irError = normalizedError(400, `Could not translate the request: ${safeMessage(error)}`, errorTypeFor(family, 400), 'translation_error');
                }
                break;
              }
            }
            let translated: Obj;
            if (upstreamProtocol === 'openai') {
              translated = buildOpenAIChatRequest(ir, candidate.model.upstreamId, {
                maxTokensField: provider.maxTokensField,
                includeStreamUsage: provider.injectStreamUsage,
              });
            } else if (upstreamProtocol === 'anthropic') {
              translated = buildAnthropicRequest(ir, candidate.model.upstreamId);
            } else {
              translated = buildResponsesRequest(ir, candidate.model.upstreamId);
            }
            upstreamBody = { ...defaults, ...translated };
          }
        } catch (error) {
          const credential = error instanceof CredentialError;
          const err: NormalizedError = credential
            ? normalizedError(401, error.message, 'authentication_error', 'credential_unavailable')
            : normalizedError(500, `Could not prepare the upstream request: ${safeMessage(error)}`, 'server_error', 'request_preparation_failed');
          attempts.push({
            providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
            statusCode: null, ok: false, latencyMs: Date.now() - attemptStart, errorType: err.type, errorCode: err.code, errorMessage: err.message,
          });
          lastError = err;
          if (credential) {
            this.markCooldown(provider.id, 401, err.message);
            continue;
          }
          break;
        }

        const controller = new AbortController();
        let abortReason: 'headers' | 'idle' | 'client' | null = null;
        const firstByteMs = provider.timeoutMs ?? settings.requestTimeoutMs;
        const idleMs = provider.streamIdleTimeoutMs ?? settings.streamIdleTimeoutMs;
        const headerTimer = setTimeout(() => {
          abortReason = 'headers';
          controller.abort();
        }, firstByteMs);
        headerTimer.unref?.();
        let idleTimer: NodeJS.Timeout | null = null;
        const armIdle = (): void => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            abortReason = 'idle';
            controller.abort();
          }, idleMs);
          idleTimer.unref?.();
        };
        const clearTimers = (): void => {
          clearTimeout(headerTimer);
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = null;
        };
        let controllerClientHooked = false;
        const abortForClient = (): void => {
          if (clientClosed && !controller.signal.aborted) {
            abortReason = 'client';
            controller.abort();
          }
        };
        reply.raw.on('close', abortForClient);
        controllerClientHooked = true;
        const url = endpointUrl(provider.baseUrl!, upstreamProtocol);
        let response: Response;
        try {
          response = await this.fetchImpl(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(upstreamBody),
            signal: controller.signal,
          });
          clearTimeout(headerTimer);
          if (abortReason === null && !clientClosed) armIdle();
        } catch (error) {
          clearTimers();
          if (controllerClientHooked) reply.raw.off('close', abortForClient);
          if (abortReason === 'client' || clientClosed) {
            attempts.push({
              providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
              statusCode: null, ok: true, latencyMs: Date.now() - attemptStart, errorType: 'client_disconnected', errorCode: 'client_disconnected', errorMessage: 'Client disconnected before upstream response',
            });
            break;
          }
          const timedOut = abortReason === 'headers' || abortReason === 'idle' || (error instanceof Error && error.name === 'AbortError');
          const err = timedOut
            ? normalizedError(504, `Provider "${provider.name}" timed out`, 'upstream_timeout', 'upstream_timeout')
            : normalizedError(502, `Provider "${provider.name}" could not be reached: ${safeMessage(error)}`, 'upstream_network_error', 'upstream_network_error');
          attempts.push({
            providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
            statusCode: null, ok: false, latencyMs: Date.now() - attemptStart, errorType: err.type, errorCode: err.code, errorMessage: err.message,
          });
          lastError = err;
          this.markCooldown(provider.id, null, err.message);
          continue;
        }

        if (!response.ok) {
          let text = '';
          try {
            text = await response.text();
          } catch {
            text = '';
          }
          clearTimers();
          if (controllerClientHooked) reply.raw.off('close', abortForClient);
          if (clientClosed) break;
          const err = parseUpstreamError(response.status, text, upstreamProtocol);
          attempts.push({
            providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
            statusCode: response.status, ok: false, latencyMs: Date.now() - attemptStart,
            errorType: err.type, errorCode: err.code, errorMessage: err.message,
          });
          lastError = err;
          const retryable = response.status === 401 || response.status === 403 || response.status === 404
            || response.status === 408 || response.status === 409 || response.status === 425
            || response.status === 429 || response.status >= 500;
          if (retryable) {
            this.markCooldown(provider.id, response.status, err.message);
            continue;
          }
          break;
        }

        if (!response.body) {
          clearTimers();
          if (controllerClientHooked) reply.raw.off('close', abortForClient);
          const err = normalizedError(502, 'Upstream returned an empty response body', 'upstream_invalid_response', 'empty_response');
          attempts.push({
            providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
            statusCode: response.status, ok: false, latencyMs: Date.now() - attemptStart, errorType: err.type, errorCode: err.code, errorMessage: err.message,
          });
          lastError = err;
          continue;
        }

        if (stream) {
          // From here on bytes are committed to the client: failover is no longer possible.
          reply.hijack();
          reply.raw.statusCode = 200;
          reply.raw.setHeader('content-type', 'text/event-stream; charset=utf-8');
          reply.raw.setHeader('cache-control', 'no-cache, no-transform');
          reply.raw.setHeader('connection', 'keep-alive');
          reply.raw.setHeader('x-accel-buffering', 'no');
          reply.raw.setHeader('x-request-id', requestId);
          reply.raw.flushHeaders();
          armIdle();
          const result = await this.pipeStream({
            request, reply, candidate, provider, upstreamProtocol, native, response, controller, getAbortReason: () => abortReason,
            idleReset: armIdle, clientWantsUsage: isObj(rawBody.stream_options) && rawBody.stream_options.include_usage === true,
            requestedModel, requestId, clientClosed: () => clientClosed,
            encoder: native ? null : createEncoder(options.clientProtocol === 'openai-chat' ? 'openai' : options.clientProtocol, requestedModel, isObj(rawBody.stream_options) && rawBody.stream_options.include_usage === true),
          });
          clearTimers();
          if (controllerClientHooked) reply.raw.off('close', abortForClient);
          const latency = Date.now() - started;
          const ttftMs = result.firstVisibleAt !== null ? result.firstVisibleAt - started : null;
          if (result.outcome === 'client_disconnected') {
            attempts.push({
              providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
              statusCode: 200, ok: true, latencyMs: Date.now() - attemptStart, errorType: 'client_disconnected', errorCode: 'client_disconnected', errorMessage: 'Client disconnected during stream',
            });
            completed = true;
            this.finalizeLog({
              clientInfo,
              requestId, started, completedAt: Date.now(), options, requestedModel, stream: true, route, candidate, provider,
              upstreamProtocol, statusCode: 200, outcome: 'client_disconnected', errorType: 'client_disconnected', errorCode: 'client_disconnected',
              errorMessage: 'Client disconnected during stream', latencyMs: latency, ttftMs, usage: result.usage, attempts,
            });
            return;
          }
          if (result.outcome === 'error') {
            const err = normalizedError(200, result.errorMessage ?? 'Upstream stream failed', result.errorType ?? 'upstream_stream_error', result.errorCode ?? 'upstream_stream_error');
            attempts.push({
              providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
              statusCode: 200, ok: false, latencyMs: Date.now() - attemptStart, errorType: err.type, errorCode: err.code, errorMessage: err.message,
            });
            completed = true;
            this.finalizeLog({
              clientInfo,
              requestId, started, completedAt: Date.now(), options, requestedModel, stream: true, route, candidate, provider,
              upstreamProtocol, statusCode: 200, outcome: 'error', errorType: err.type, errorCode: err.code, errorMessage: err.message,
              latencyMs: latency, ttftMs, usage: result.usage, attempts,
            });
            return;
          }
          attempts.push({
            providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
            statusCode: 200, ok: true, latencyMs: Date.now() - attemptStart,
          });
          this.cooldowns.delete(provider.id);
          completed = true;
          this.finalizeLog({
            clientInfo,
            requestId, started, completedAt: Date.now(), options, requestedModel, stream: true, route, candidate, provider,
            upstreamProtocol, statusCode: 200, outcome: 'success', latencyMs: latency, ttftMs, usage: result.usage, attempts,
          });
          return;
        }

        // Non-streaming response body.
        let bytes: Buffer;
        try {
          bytes = await this.readAll(response.body, armIdle);
          clearTimers();
          if (controllerClientHooked) reply.raw.off('close', abortForClient);
        } catch (error) {
          clearTimers();
          if (controllerClientHooked) reply.raw.off('close', abortForClient);
          if (abortReason === 'client' || clientClosed) break;
          const err = abortReason === 'idle' || (error instanceof Error && error.name === 'AbortError')
            ? normalizedError(504, `Provider "${provider.name}" timed out while reading the response`, 'upstream_timeout', 'upstream_timeout')
            : normalizedError(502, `Connection to provider "${provider.name}" was interrupted: ${safeMessage(error)}`, 'upstream_network_error', 'upstream_network_error');
          attempts.push({
            providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
            statusCode: 200, ok: false, latencyMs: Date.now() - attemptStart, errorType: err.type, errorCode: err.code, errorMessage: err.message,
          });
          lastError = err;
          this.markCooldown(provider.id, null, err.message);
          continue;
        }
        let raw: unknown;
        try {
          raw = JSON.parse(bytes.toString('utf8'));
          if (!isObj(raw)) throw new Error('response is not a JSON object');
          if (isObj(raw.error) && raw.choices === undefined && raw.output === undefined && raw.type !== 'message') {
            throw new Error('upstream returned an error object with HTTP 200');
          }
        } catch (error) {
          const err = normalizedError(502, `Provider "${provider.name}" returned an invalid JSON response: ${safeMessage(error)}`, 'upstream_invalid_response', 'invalid_json');
          attempts.push({
            providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
            statusCode: 200, ok: false, latencyMs: Date.now() - attemptStart, errorType: err.type, errorCode: err.code, errorMessage: err.message,
          });
          lastError = err;
          this.markCooldown(provider.id, null, err.message);
          continue;
        }
        let final: IRFinalResponse | null = null;
        let clientPayload: unknown = raw;
        try {
          if (!native) {
            if (upstreamProtocol === 'openai') final = parseOpenAIChatResponse(raw);
            else if (upstreamProtocol === 'anthropic') final = parseAnthropicResponse(raw);
            else final = parseResponsesResponse(raw);
            if (options.clientProtocol === 'openai-chat') clientPayload = encodeOpenAIChatResponse(final, requestedModel);
            else if (options.clientProtocol === 'anthropic') clientPayload = encodeAnthropicResponse(final, requestedModel);
            else clientPayload = encodeResponsesResponse(final, requestedModel);
          }
        } catch (error) {
          const err = normalizedError(502, `Could not translate the upstream response: ${safeMessage(error)}`, 'translation_error', 'translation_error');
          attempts.push({
            providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
            statusCode: 200, ok: false, latencyMs: Date.now() - attemptStart, errorType: err.type, errorCode: err.code, errorMessage: err.message,
          });
          lastError = err;
          continue;
        }
        const usage = final ? final.usage : extractNativeUsage(upstreamProtocol, raw);
        attempts.push({
          providerId: provider.id, providerName: provider.name, protocol: upstreamProtocol, model: candidate.model.upstreamId,
          statusCode: 200, ok: true, latencyMs: Date.now() - attemptStart,
        });
        this.cooldowns.delete(provider.id);
        completed = true;
        this.finalizeLog({
          clientInfo,
          requestId, started, completedAt: Date.now(), options, requestedModel, stream: false, route, candidate, provider,
          upstreamProtocol, statusCode: 200, outcome: 'success', latencyMs: Date.now() - started, ttftMs: null, usage, attempts,
        });
        reply.header('x-request-id', requestId).code(200).type('application/json').send(clientPayload);
        return;
      }

      // No candidate returned a usable response.
      let error: NormalizedError;
      if (clientClosed) {
        error = normalizedError(499, 'Client disconnected', 'client_disconnected', 'client_disconnected');
      } else if (irError) {
        error = irError;
      } else {
        error = lastError ?? normalizedError(502, 'No upstream provider was available', 'upstream_unavailable', 'upstream_unavailable');
      }
      const statusForLog = error.status === 200 ? 502 : error.status;
      this.finalizeLog({
        clientInfo,
        requestId, started, completedAt: Date.now(), options, requestedModel, stream, route,
        candidate: lastCandidate,
        provider: lastCandidate?.provider ?? null,
        upstreamProtocol: lastCandidate?.provider.protocol ?? null,
        statusCode: statusForLog,
        ...(clientClosed ? { outcome: 'client_disconnected' as const } : {}),
        errorType: irError ? errorTypeToClient(family, error.status, error.type) : error.type,
        errorCode: error.code,
        errorMessage: error.message,
        latencyMs: Date.now() - started,
        ttftMs: null,
        usage: null,
        attempts,
      });
      if (!clientClosed) {
        this.sendError(reply, requestId, family, { ...error, status: statusForLog });
      } else if (!reply.raw.headersSent) {
        reply.raw.statusCode = 499;
        reply.raw.end();
      }
    } finally {
      completed = true;
      reply.raw.off('close', onClientClose);
    }
  }

  private async readAll(body: ReadableStream<Uint8Array>, onActivity: () => void): Promise<Buffer> {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        onActivity();
        if (value) chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks);
    } finally {
      reader.releaseLock();
    }
  }

  private finalizeLog(input: {
    requestId: string;
    started: number;
    completedAt: number;
    options: InferenceRouteOptions;
    requestedModel: string;
    stream: boolean;
    route: ResolvedRoute;
    candidate: Candidate | null;
    provider: ProviderRuntime | null;
    upstreamProtocol: UpstreamProtocol | null;
    statusCode: number;
    outcome?: 'success' | 'error' | 'client_disconnected';
    errorType?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    latencyMs: number;
    ttftMs: number | null;
    usage: Usage | null;
    attempts: AttemptInput[];
    clientInfo?: ClientIdentity;
  }): void {
    const usage = input.usage && hasUsage(input.usage) ? input.usage : null;
    const cost = finalCost(usage, input.candidate?.model.pricing ?? null);
    const log: RequestLogInput = {
      requestId: input.requestId,
      ts: input.started,
      completedAt: input.completedAt,
      clientProtocol: input.options.clientProtocol,
      surface: input.options.surface,
      providerId: input.provider?.id ?? null,
      providerName: input.provider?.name ?? null,
      resolvedModel: input.candidate?.model.upstreamId ?? null,
      upstreamProtocol: input.upstreamProtocol,
      requestedModel: input.requestedModel,
      stream: input.stream,
      statusCode: input.statusCode,
      outcome: input.outcome ?? 'error',
      errorType: input.errorType ?? null,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ? redactSecrets(input.errorMessage) : null,
      latencyMs: input.latencyMs,
      ttftMs: input.ttftMs,
      usage,
      costUsd: cost.costUsd,
      pricingStatus: cost.pricingStatus,
      inputCostUsd: cost.inputCostUsd,
      outputCostUsd: cost.outputCostUsd,
      cacheReadCostUsd: cost.cacheReadCostUsd,
      cacheWriteCostUsd: cost.cacheWriteCostUsd,
      attempts: input.attempts,
      aliasUsed: input.route.isAlias ? input.route.aliasUsed ?? null : null,
      ...(input.clientInfo ? {
        clientName: input.clientInfo.name,
        clientVersion: input.clientInfo.version,
        userAgent: input.clientInfo.userAgent,
        clientIp: input.clientInfo.ip,
        clientMeta: input.clientInfo.meta,
      } : {}),
    };
    try {
      this.db.recordRequest(log);
    } catch {
      // SQLite failures are deliberately isolated from request serving.
    }
  }

  private async pipeStream(input: {
    request: FastifyRequest;
    reply: FastifyReply;
    candidate: Candidate;
    provider: ProviderRuntime;
    upstreamProtocol: UpstreamProtocol;
    native: boolean;
    response: Response;
    controller: AbortController;
    getAbortReason: () => string | null;
    idleReset: () => void;
    clientWantsUsage: boolean;
    requestedModel: string;
    requestId: string;
    clientClosed: () => boolean;
    encoder: StreamEncoder | null;
  }): Promise<{ outcome: 'success' | 'error' | 'client_disconnected'; firstVisibleAt: number | null; usage: Usage | null; errorMessage?: string; errorType?: string; errorCode?: string }> {
    const raw = input.reply.raw;
    const state: ObservationState = { usage: emptyUsage(), visible: false, finished: false };
    let firstVisibleAt: number | null = null;
    let clientGone = false;
    const waitDrain = async (): Promise<void> => {
      if (raw.destroyed || raw.writableEnded) return;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          raw.off('drain', done);
          raw.off('close', done);
          raw.off('error', done);
          resolve();
        };
        raw.once('drain', done);
        raw.once('close', done);
        raw.once('error', done);
      });
    };
    const writeOut = async (data: string | Uint8Array): Promise<boolean> => {
      if (clientGone || input.clientClosed() || raw.destroyed || raw.writableEnded) {
        clientGone = true;
        return false;
      }
      let ok: boolean;
      try {
        ok = raw.write(data);
      } catch {
        clientGone = true;
        return false;
      }
      if (!ok) {
        await waitDrain();
        if (raw.destroyed || raw.writableEnded) {
          clientGone = true;
          return false;
        }
      }
      return true;
    };
    const markVisible = (): void => {
      if (state.visible && firstVisibleAt === null) firstVisibleAt = Date.now();
    };
    const body = input.response.body!;
    const abortIsClient = (): boolean => clientGone || input.clientClosed() || input.getAbortReason() === 'client';

    try {
      if (input.native) {
        if (input.upstreamProtocol === 'openai' && input.native && input.provider.injectStreamUsage && !input.clientWantsUsage) {
          // Native Chat passthrough with usage-only final chunk filtering.
          const decoder = new SSEDecoder();
          const textDecoder = new TextDecoder();
          const reader = body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              input.idleReset();
              if (value) {
                const text = textDecoder.decode(value, { stream: true });
                for (const evt of decoder.push(text)) {
                  observeNativeEvent('openai', evt, state);
                  markVisible();
                  let skip = false;
                  if (evt.data && evt.data.trim() !== '[DONE]') {
                    try {
                      const parsed: unknown = JSON.parse(evt.data);
                      if (isObj(parsed) && parsed.usage !== undefined && Array.isArray(parsed.choices) && parsed.choices.length === 0) skip = true;
                    } catch {
                      // Preserve malformed frames for the client untouched.
                    }
                  }
                  if (!skip && !(await writeOut(Buffer.from(evt.raw, 'utf8')))) {
                    clientGone = true;
                    input.controller.abort();
                    break;
                  }
                }
              }
              if (clientGone) break;
            }
            if (!clientGone) {
              const tail = textDecoder.decode();
              if (tail) for (const evt of decoder.push(tail)) {
                observeNativeEvent('openai', evt, state);
                markVisible();
                await writeOut(Buffer.from(evt.raw, 'utf8'));
              }
              for (const evt of decoder.flush()) {
                observeNativeEvent('openai', evt, state);
                markVisible();
                await writeOut(Buffer.from(evt.raw, 'utf8'));
              }
            }
          } finally {
            reader.releaseLock();
          }
        } else {
          // Native passthrough of raw bytes (Anthropic/Responses, or Chat when
          // the client asked for usage / injection is disabled).
          const reader = body.getReader();
          const decoder = new SSEDecoder();
          const textDecoder = new TextDecoder();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              input.idleReset();
              if (value) {
                const text = textDecoder.decode(value, { stream: true });
                for (const evt of decoder.push(text)) {
                  observeNativeEvent(input.upstreamProtocol, evt, state);
                  markVisible();
                }
                if (!(await writeOut(value))) {
                  clientGone = true;
                  input.controller.abort();
                  break;
                }
              }
              if (clientGone) break;
            }
            if (!clientGone) {
              const tail = textDecoder.decode();
              if (tail) for (const evt of decoder.push(tail)) {
                observeNativeEvent(input.upstreamProtocol, evt, state);
                markVisible();
              }
              for (const evt of decoder.flush()) {
                observeNativeEvent(input.upstreamProtocol, evt, state);
                markVisible();
              }
            }
          } finally {
            reader.releaseLock();
          }
        }
      } else {
        const encoder = input.encoder!;
        const frames = sseFrames(body, () => input.idleReset());
        let streamError: { message: string; type?: string; code?: string } | null = null;
        try {
          for await (const event of parseUpstreamStream(input.upstreamProtocol, frames)) {
            if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
              if (event.text) state.visible = true;
            } else if (event.type === 'tool_start') {
              if (event.name) state.visible = true;
            } else if (event.type === 'tool_delta') {
              if (event.delta) state.visible = true;
            } else if (event.type === 'usage') {
              state.usage = mergeUsage(state.usage, event.usage);
            } else if (event.type === 'error') {
              state.visible = true;
              streamError = { message: event.message, ...(event.errorType ? { type: event.errorType } : {}), ...(event.code ? { code: event.code } : {}) };
              input.controller.abort();
              break;
            }
            markVisible();
            const out = encoder.onEvent(event);
            for (const chunk of out) {
              if (!(await writeOut(chunk))) {
                clientGone = true;
                input.controller.abort();
                break;
              }
            }
            if (clientGone || streamError) {
              input.controller.abort();
              break;
            }
          }
        } catch (error) {
          if (!abortIsClient()) {
            streamError = {
              message: error instanceof Error && error.name === 'AbortError' ? 'Upstream stream timed out' : `Upstream stream was interrupted: ${safeMessage(error)}`,
              type: 'upstream_stream_error',
              code: input.getAbortReason() === 'idle' ? 'upstream_stream_timeout' : 'upstream_stream_interrupted',
            };
          }
        }
        if (clientGone || abortIsClient()) {
          return { outcome: 'client_disconnected', firstVisibleAt, usage: hasUsage(state.usage) ? state.usage : null };
        }
        if (streamError) {
          try {
            const errFrames = encoder.emitError(
              redactSecrets(streamError.message),
              streamError.type ?? (input.upstreamProtocol === 'anthropic' ? 'api_error' : 'server_error'),
              streamError.code ?? 'upstream_stream_error',
            );
            for (const chunk of errFrames) await writeOut(chunk);
            raw.end();
          } catch {
            // Client may have gone away.
          }
          return {
            outcome: 'error', firstVisibleAt, usage: hasUsage(state.usage) ? state.usage : null,
            errorMessage: redactSecrets(streamError.message), errorType: streamError.type ?? 'upstream_stream_error', errorCode: streamError.code ?? 'upstream_stream_error',
          };
        }
        for (const chunk of encoder.end()) {
          if (!(await writeOut(chunk))) {
            clientGone = true;
            break;
          }
        }
      }
      if (clientGone || abortIsClient()) {
        try {
          input.controller.abort();
        } catch {
          // already aborted
        }
        return { outcome: 'client_disconnected', firstVisibleAt, usage: hasUsage(state.usage) ? state.usage : null };
      }
      // Idle timeout / network failure may surface as a reader rejection outside
      // the translated branch; handle protocol-native error events from upstream.
      if (state.error) {
        try {
          raw.end();
        } catch {
          // ignore
        }
        return {
          outcome: 'error', firstVisibleAt, usage: hasUsage(state.usage) ? state.usage : null,
          errorMessage: redactSecrets(state.error.message), errorType: state.error.errorType ?? 'upstream_stream_error', errorCode: state.error.code ?? 'upstream_stream_error',
        };
      }
      try {
        raw.end();
      } catch {
        // ignore close race
      }
      return { outcome: 'success', firstVisibleAt, usage: hasUsage(state.usage) ? state.usage : null };
    } catch (error) {
      if (abortIsClient() || input.clientClosed()) {
        return { outcome: 'client_disconnected', firstVisibleAt, usage: hasUsage(state.usage) ? state.usage : null };
      }
      const reason = input.getAbortReason();
      const timedOut = reason === 'idle' || reason === 'headers' || (error instanceof Error && error.name === 'AbortError');
      const errorType = timedOut ? 'upstream_timeout' : 'upstream_stream_interrupted';
      const errorCode = timedOut ? 'upstream_stream_timeout' : 'upstream_stream_interrupted';
      const message = timedOut ? 'Upstream stream timed out' : `Upstream stream was interrupted: ${safeMessage(error)}`;
      // For translated streams use the encoder's protocol-native error frame;
      // for native passthrough craft the matching SSE error event.
      try {
        if (!raw.destroyed && !raw.writableEnded) {
          const out = input.encoder && !input.native
            ? input.encoder.emitError(message, input.upstreamProtocol === 'anthropic' ? 'api_error' : 'server_error', errorCode)
            : [nativeStreamErrorFrame(input.upstreamProtocol, redactSecrets(message), input.upstreamProtocol === 'anthropic' ? 'api_error' : 'server_error', errorCode)];
          for (const chunk of out) await writeOut(chunk);
          raw.end();
        }
      } catch {
        // ignore close race while reporting
      }
      return {
        outcome: 'error', firstVisibleAt, usage: hasUsage(state.usage) ? state.usage : null,
        errorMessage: redactSecrets(message), errorType, errorCode,
      };
    }
  }
}

export { GatewayError, errorMessageFor, emptyUsage };
