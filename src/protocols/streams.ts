import type {
  IRFinalResponse,
  IRStreamEvent,
  StopReason,
  StreamEncoder,
} from './ir.js';
import { randomId } from './ir.js';
import type { Usage } from '../types.js';
import { emptyUsage, hasUsage } from '../catalog/pricing.js';
import {
  anthropicUsagePayload,
  mergeUsage,
  normalizeAnthropicUsage,
  normalizeOpenAIChatUsage,
  normalizeResponsesUsage,
  openAIUsagePayload,
  responsesUsagePayload,
} from './usage.js';
import { frame, parseEventJson, type SSEDataEvent } from './sse.js';
import { toAnthropicStopReason, toChatFinishReason } from './responses.js';

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorFromOpenAI(raw: Record<string, unknown>): IRStreamEvent {
  const err = isObj(raw.error) ? raw.error : {};
  return {
    type: 'error',
    message: str(err.message) ?? str(raw.error) ?? 'Upstream stream error',
    errorType: str(err.type),
    code: str(err.code),
  };
}

/** OpenAI Chat Completions SSE -> normalized IR events. */
export async function* parseChatStream(frames: AsyncIterable<SSEDataEvent>): AsyncGenerator<IRStreamEvent> {
  let started = false;
  for await (const evt of frames) {
    const raw = parseEventJson(evt);
    if (raw === undefined) {
      if (evt.data.trim() === '[DONE]') break;
      continue;
    }
    if (!isObj(raw)) continue;
    if (raw.error) {
      yield errorFromOpenAI(raw);
      continue;
    }
    if (!started && (raw.id || raw.model || raw.choices)) {
      started = true;
      yield { type: 'start', ...(str(raw.id) ? { id: str(raw.id) } : {}), ...(str(raw.model) ? { model: str(raw.model) } : {}) };
    }
    const usage = normalizeOpenAIChatUsage(raw.usage);
    if (hasUsage(usage)) yield { type: 'usage', usage };
    const choices = Array.isArray(raw.choices) ? raw.choices : [];
    const choice = isObj(choices[0]) ? choices[0] : null;
    if (choice) {
      const delta = isObj(choice.delta) ? choice.delta : {};
      const reasoning = str(delta.reasoning_content) ?? str(delta.reasoning);
      if (reasoning) yield { type: 'reasoning_delta', text: reasoning };
      if (typeof delta.content === 'string' && delta.content !== '') {
        yield { type: 'text_delta', text: delta.content };
      } else if (Array.isArray(delta.content)) {
        for (const part of delta.content) {
          if (isObj(part) && typeof part.text === 'string' && part.text) yield { type: 'text_delta', text: part.text };
        }
      }
      if (str(delta.refusal)) yield { type: 'text_delta', text: str(delta.refusal)! };
      for (const rawCall of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!isObj(rawCall)) continue;
        const slot = typeof rawCall.index === 'number' ? rawCall.index : 0;
        const fn = isObj(rawCall.function) ? rawCall.function : {};
        const name = str(fn.name);
        if (name || rawCall.id) {
          yield {
            type: 'tool_start',
            slot,
            ...(str(rawCall.id) ? { id: str(rawCall.id) } : {}),
            name: name ?? '',
          };
        }
        if (typeof fn.arguments === 'string' && fn.arguments !== '') {
          yield { type: 'tool_delta', slot, delta: fn.arguments };
        }
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
        let reason: StopReason = 'stop';
        if (choice.finish_reason === 'length') reason = 'length';
        else if (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call') reason = 'tool_calls';
        else if (choice.finish_reason === 'content_filter') reason = 'content_filter';
        yield { type: 'finish', reason };
      }
    }
  }
}

/** Anthropic Messages SSE -> normalized IR events. */
export async function* parseAnthropicStream(frames: AsyncIterable<SSEDataEvent>): AsyncGenerator<IRStreamEvent> {
  let usage: Usage = emptyUsage();
  const blockTypes = new Map<number, 'text' | 'thinking' | 'tool' | 'ignored'>();
  const toolById = new Map<number, { id: string; name: string }>();
  for await (const evt of frames) {
    const raw = parseEventJson(evt);
    if (!isObj(raw)) continue;
    const type = str(raw.type) ?? evt.event;
    if (type === 'message_start') {
      const message = isObj(raw.message) ? raw.message : {};
      yield {
        type: 'start',
        ...(str(message.id) ? { id: str(message.id) } : {}),
        ...(str(message.model) ? { model: str(message.model) } : {}),
      };
      usage = mergeUsage(usage, normalizeAnthropicUsage(message.usage));
      if (hasUsage(usage)) yield { type: 'usage', usage };
    } else if (type === 'content_block_start') {
      const index = typeof raw.index === 'number' ? raw.index : 0;
      const block = isObj(raw.content_block) ? raw.content_block : {};
      const blockType = str(block.type);
      if (blockType === 'text') {
        blockTypes.set(index, 'text');
        if (typeof block.text === 'string' && block.text !== '') yield { type: 'text_delta', text: block.text };
      } else if (blockType === 'thinking') {
        blockTypes.set(index, 'thinking');
        if (typeof block.thinking === 'string' && block.thinking !== '') yield { type: 'reasoning_delta', text: block.thinking };
        if (typeof block.signature === 'string' && block.signature !== '') yield { type: 'signature_delta', signature: block.signature };
      } else if (blockType === 'tool_use') {
        blockTypes.set(index, 'tool');
        const id = str(block.id) ?? randomId('toolu_');
        const name = str(block.name) ?? '';
        toolById.set(index, { id, name });
        yield { type: 'tool_start', slot: index, id, name };
        if (isObj(block.input) && Object.keys(block.input).length > 0) {
          yield { type: 'tool_delta', slot: index, delta: JSON.stringify(block.input) };
        }
      } else {
        blockTypes.set(index, 'ignored');
      }
    } else if (type === 'content_block_delta') {
      const index = typeof raw.index === 'number' ? raw.index : 0;
      const delta = isObj(raw.delta) ? raw.delta : {};
      const deltaType = str(delta.type);
      if (deltaType === 'text_delta' && typeof delta.text === 'string') {
        if (delta.text !== '') yield { type: 'text_delta', text: delta.text };
      } else if (deltaType === 'thinking_delta' && typeof delta.thinking === 'string') {
        if (delta.thinking !== '') yield { type: 'reasoning_delta', text: delta.thinking };
      } else if (deltaType === 'signature_delta' && typeof delta.signature === 'string') {
        if (delta.signature !== '') yield { type: 'signature_delta', signature: delta.signature };
      } else if (deltaType === 'input_json_delta' && typeof delta.partial_json === 'string') {
        if (blockTypes.get(index) !== 'tool') {
          const existing = toolById.get(index);
          if (!existing) {
            const id = randomId('toolu_');
            toolById.set(index, { id, name: '' });
            blockTypes.set(index, 'tool');
            yield { type: 'tool_start', slot: index, id, name: '' };
          }
        }
        if (delta.partial_json !== '') yield { type: 'tool_delta', slot: index, delta: delta.partial_json };
      }
    } else if (type === 'content_block_stop') {
      const index = typeof raw.index === 'number' ? raw.index : 0;
      if (blockTypes.get(index) === 'tool') yield { type: 'tool_end', slot: index };
    } else if (type === 'message_delta') {
      const delta = isObj(raw.delta) ? raw.delta : {};
      usage = mergeUsage(usage, normalizeAnthropicUsage(raw.usage));
      if (hasUsage(usage)) yield { type: 'usage', usage };
      const stop = str(delta.stop_reason);
      if (stop) {
        let reason: StopReason = 'stop';
        if (stop === 'max_tokens') reason = 'length';
        else if (stop === 'tool_use') reason = 'tool_calls';
        else if (stop === 'refusal') reason = 'content_filter';
        else if (stop === 'stop_sequence') reason = 'stop_sequence';
        yield { type: 'finish', reason };
      }
    } else if (type === 'message_stop') {
      break;
    } else if (type === 'error') {
      const err = isObj(raw.error) ? raw.error : {};
      yield {
        type: 'error',
        message: str(err.message) ?? 'Anthropic upstream stream error',
        errorType: str(err.type) ?? 'api_error',
        code: str(err.type) ?? 'api_error',
      };
    }
  }
}

/** OpenAI Responses SSE -> normalized IR events. */
export async function* parseResponsesStream(frames: AsyncIterable<SSEDataEvent>): AsyncGenerator<IRStreamEvent> {
  const argsBySlot = new Map<number, string>();
  const slotByItemId = new Map<string, number>();
  const toolsSeen = new Set<number>();
  let sawTool = false;
  for await (const evt of frames) {
    const raw = parseEventJson(evt);
    if (!isObj(raw)) continue;
    const type = str(raw.type) ?? evt.event ?? '';
    if (type === 'response.created' || type === 'response.in_progress') {
      const response = isObj(raw.response) ? raw.response : {};
      if (type === 'response.created') {
        yield {
          type: 'start',
          ...(str(response.id) ? { id: str(response.id) } : {}),
          ...(str(response.model) ? { model: str(response.model) } : {}),
        };
      }
    } else if (type === 'response.output_item.added') {
      const item = isObj(raw.item) ? raw.item : {};
      const outputIndex = typeof raw.output_index === 'number' ? raw.output_index : 0;
      if (item.type === 'function_call') {
        const slot = outputIndex;
        const id = str(item.call_id) ?? str(item.id) ?? randomId('call_');
        const name = str(item.name) ?? '';
        toolsSeen.add(slot);
        sawTool = true;
        if (str(item.id)) slotByItemId.set(str(item.id)!, slot);
        yield { type: 'tool_start', slot, id, name };
        if (typeof item.arguments === 'string' && item.arguments !== '') {
          argsBySlot.set(slot, item.arguments);
          yield { type: 'tool_delta', slot, delta: item.arguments };
        }
      }
    } else if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
      const delta = str(raw.delta);
      if (delta) yield { type: 'text_delta', text: delta };
    } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      const delta = str(raw.delta);
      if (delta) yield { type: 'reasoning_delta', text: delta };
    } else if (type === 'response.function_call_arguments.delta') {
      let slot = typeof raw.output_index === 'number' ? raw.output_index : undefined;
      if (slot === undefined && str(raw.item_id)) slot = slotByItemId.get(str(raw.item_id)!);
      if (slot === undefined) slot = 0;
      const delta = str(raw.delta) ?? '';
      if (!toolsSeen.has(slot)) {
        toolsSeen.add(slot);
        sawTool = true;
        yield { type: 'tool_start', slot, id: str(raw.call_id) ?? `call_${slot}`, name: str(raw.name) ?? '' };
      }
      argsBySlot.set(slot, (argsBySlot.get(slot) ?? '') + delta);
      if (delta) yield { type: 'tool_delta', slot, delta };
    } else if (type === 'response.output_item.done') {
      const item = isObj(raw.item) ? raw.item : {};
      if (item.type === 'function_call') {
        const slot = typeof raw.output_index === 'number'
          ? raw.output_index
          : (str(item.id) ? slotByItemId.get(str(item.id)!) : undefined) ?? 0;
        if (!toolsSeen.has(slot)) {
          toolsSeen.add(slot);
          sawTool = true;
          yield { type: 'tool_start', slot, id: str(item.call_id) ?? str(item.id) ?? `call_${slot}`, name: str(item.name) ?? '' };
        }
        const full = str(item.arguments) ?? '';
        const accumulated = argsBySlot.get(slot) ?? '';
        if (full && full !== accumulated) {
          if (full.startsWith(accumulated)) {
            const rest = full.slice(accumulated.length);
            argsBySlot.set(slot, full);
            if (rest) yield { type: 'tool_delta', slot, delta: rest };
          } else if (!accumulated) {
            argsBySlot.set(slot, full);
            yield { type: 'tool_delta', slot, delta: full };
          }
        }
        yield { type: 'tool_end', slot };
      }
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      const response = isObj(raw.response) ? raw.response : {};
      const usage = normalizeResponsesUsage(response.usage);
      if (hasUsage(usage)) yield { type: 'usage', usage };
      let reason: StopReason = 'stop';
      if (type === 'response.incomplete') {
        const details = isObj(response.incomplete_details) ? response.incomplete_details : {};
        reason = details.reason === 'content_filter' ? 'content_filter' : 'length';
      } else {
        // A completed response may still carry function_call items.
        const output = Array.isArray(response.output) ? response.output : [];
        if (sawTool || output.some((item) => isObj(item) && item.type === 'function_call')) reason = 'tool_calls';
      }
      yield { type: 'finish', reason };
    } else if (type === 'response.failed') {
      const response = isObj(raw.response) ? raw.response : {};
      const err = isObj(response.error) ? response.error : {};
      yield {
        type: 'error',
        message: str(err.message) ?? 'Responses upstream failed',
        errorType: 'server_error',
        code: str(err.code) ?? 'response_failed',
      };
    } else if (type === 'error') {
      yield {
        type: 'error',
        message: str(raw.message) ?? 'Responses upstream stream error',
        errorType: 'server_error',
        code: str(raw.code) ?? 'upstream_error',
      };
    }
  }
}

export async function* parseUpstreamStream(protocol: 'openai' | 'anthropic' | 'openai-responses', frames: AsyncIterable<SSEDataEvent>): AsyncGenerator<IRStreamEvent> {
  if (protocol === 'anthropic') yield* parseAnthropicStream(frames);
  else if (protocol === 'openai-responses') yield* parseResponsesStream(frames);
  else yield* parseChatStream(frames);
}

function addUsage(target: Usage, incoming: Usage): void {
  const merged = mergeUsage(target, incoming);
  Object.assign(target, merged);
}

/** OpenAI Chat Completions streaming encoder used for translated responses. */
export class ChatEncoder implements StreamEncoder {
  readonly protocol = 'openai' as const;
  private started = false;
  private id = randomId('chatcmpl-');
  private readonly created = Math.floor(Date.now() / 1000);
  private usage: Usage = emptyUsage();
  private finishReason: StopReason = 'stop';
  private readonly toolIndex = new Map<number, number>();
  private nextToolIndex = 0;
  private hasTools = false;
  private failed = false;
  emittedVisible = false;

  constructor(private readonly requestedModel: string, private readonly includeUsage = false) {}

  private chunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
    return frame(undefined, {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.requestedModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
  }

  private ensureStart(): string[] {
    if (this.started) return [];
    this.started = true;
    return [this.chunk({ role: 'assistant', content: '' })];
  }

  onEvent(event: IRStreamEvent): string[] {
    if (this.failed) return [];
    switch (event.type) {
      case 'start':
        if (event.id?.startsWith('chatcmpl')) this.id = event.id;
        return this.ensureStart();
      case 'text_delta': {
        const out = this.ensureStart();
        if (event.text) {
          this.emittedVisible = true;
          out.push(this.chunk({ content: event.text }));
        }
        return out;
      }
      case 'reasoning_delta': {
        const out = this.ensureStart();
        if (event.text) {
          this.emittedVisible = true;
          out.push(this.chunk({ reasoning_content: event.text }));
        }
        return out;
      }
      case 'signature_delta':
        return [];
      case 'tool_start': {
        const out = this.ensureStart();
        if (this.toolIndex.has(event.slot)) {
          // A provider may repeat an id/name on later deltas; ignore repeats.
          return out;
        }
        const index = this.nextToolIndex++;
        this.toolIndex.set(event.slot, index);
        this.hasTools = true;
        if (event.name) this.emittedVisible = true;
        out.push(this.chunk({
          tool_calls: [{
            index,
            ...(event.id ? { id: event.id } : { id: randomId('call_') }),
            type: 'function',
            function: { name: event.name, arguments: '' },
          }],
        }));
        return out;
      }
      case 'tool_delta': {
        const index = this.toolIndex.get(event.slot) ?? 0;
        if (!this.toolIndex.has(event.slot)) this.toolIndex.set(event.slot, index);
        if (event.delta) this.emittedVisible = true;
        return event.delta ? [this.chunk({ tool_calls: [{ index, function: { arguments: event.delta } }] })] : [];
      }
      case 'usage':
        addUsage(this.usage, event.usage);
        return [];
      case 'finish':
        this.finishReason = event.reason;
        return [];
      case 'error':
        return this.emitError(event.message, event.errorType, event.code);
      default:
        return [];
    }
  }

  end(): string[] {
    if (this.failed) return [];
    const out = this.ensureStart();
    let reason: StopReason = this.finishReason;
    if (this.hasTools && reason === 'stop') reason = 'tool_calls';
    out.push(this.chunk({}, toChatFinishReason(reason)));
    if (this.includeUsage && hasUsage(this.usage)) {
      out.push(frame(undefined, {
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.requestedModel,
        choices: [],
        usage: openAIUsagePayload(this.usage),
      }));
    }
    out.push(frame(undefined, '[DONE]'));
    return out;
  }

  emitError(message: string, errorType?: string, code?: string): string[] {
    this.failed = true;
    return [
      frame(undefined, { error: { message, type: errorType ?? 'server_error', code: code ?? 'upstream_stream_error', param: null } }),
      frame(undefined, '[DONE]'),
    ];
  }
}

/** Anthropic Messages SSE encoder for translated responses. */
export class AnthropicEncoder implements StreamEncoder {
  readonly protocol = 'anthropic' as const;
  private started = false;
  private id = randomId('msg_');
  private readonly created = Math.floor(Date.now() / 1000);
  private usage: Usage = emptyUsage();
  private finishReason: StopReason = 'stop';
  private nextBlockIndex = 0;
  private active: { type: 'text' | 'thinking'; index: number; signature: string } | null = null;
  private readonly tools = new Map<number, { id: string; name: string; args: string }>();
  private failed = false;
  emittedVisible = false;

  constructor(private readonly requestedModel: string) {}

  private event(event: string, data: Record<string, unknown>): string {
    return frame(event, { type: event, ...data });
  }

  private ensureStart(): string[] {
    if (this.started) return [];
    this.started = true;
    return [this.event('message_start', {
      message: {
        id: this.id,
        type: 'message',
        role: 'assistant',
        model: this.requestedModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })];
  }

  private closeActive(): string[] {
    if (!this.active) return [];
    const out: string[] = [];
    if (this.active.type === 'thinking' && this.active.signature) {
      out.push(this.event('content_block_delta', {
        index: this.active.index,
        delta: { type: 'signature_delta', signature: this.active.signature },
      }));
    }
    out.push(this.event('content_block_stop', { index: this.active.index }));
    this.active = null;
    return out;
  }

  private openBlock(type: 'text' | 'thinking'): string[] {
    const out = this.closeActive();
    const index = this.nextBlockIndex++;
    this.active = { type, index, signature: '' };
    out.push(this.event('content_block_start', {
      index,
      content_block: type === 'text'
        ? { type: 'text', text: '' }
        : { type: 'thinking', thinking: '', signature: '' },
    }));
    return out;
  }

  onEvent(event: IRStreamEvent): string[] {
    if (this.failed) return [];
    switch (event.type) {
      case 'start':
        if (event.id?.startsWith('msg_')) this.id = event.id;
        return this.ensureStart();
      case 'text_delta': {
        if (!event.text) return [];
        const out = this.ensureStart();
        if (this.active?.type !== 'text') out.push(...this.openBlock('text'));
        this.emittedVisible = true;
        out.push(this.event('content_block_delta', {
          index: this.active!.index,
          delta: { type: 'text_delta', text: event.text },
        }));
        return out;
      }
      case 'reasoning_delta': {
        if (!event.text) return [];
        const out = this.ensureStart();
        if (this.active?.type !== 'thinking') out.push(...this.openBlock('thinking'));
        this.emittedVisible = true;
        out.push(this.event('content_block_delta', {
          index: this.active!.index,
          delta: { type: 'thinking_delta', thinking: event.text },
        }));
        return out;
      }
      case 'signature_delta':
        if (this.active?.type === 'thinking' && event.signature) this.active.signature += event.signature;
        return [];
      case 'tool_start': {
        const existing = this.tools.get(event.slot);
        if (!existing) {
          this.tools.set(event.slot, { id: event.id ?? randomId('toolu_'), name: event.name, args: '' });
        }
        return [];
      }
      case 'tool_delta': {
        const tool = this.tools.get(event.slot);
        if (tool) tool.args += event.delta;
        else this.tools.set(event.slot, { id: randomId('toolu_'), name: '', args: event.delta });
        return [];
      }
      case 'usage':
        addUsage(this.usage, event.usage);
        return [];
      case 'finish':
        this.finishReason = event.reason;
        return [];
      case 'error':
        return this.emitError(event.message, event.errorType, event.code);
      default:
        return [];
    }
  }

  end(): string[] {
    if (this.failed) return [];
    const out = this.ensureStart();
    out.push(...this.closeActive());
    for (const tool of this.tools.values()) {
      const index = this.nextBlockIndex++;
      const id = tool.id.startsWith('toolu_') ? tool.id : `toolu_${tool.id.replace(/^[a-z]+_/, '')}`;
      out.push(this.event('content_block_start', {
        index,
        content_block: { type: 'tool_use', id, name: tool.name, input: {} },
      }));
      const args = tool.args || '{}';
      if (tool.args) {
        out.push(this.event('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json: args },
        }));
      }
      out.push(this.event('content_block_stop', { index }));
      this.emittedVisible = true;
    }
    const usage = anthropicUsagePayload(this.usage);
    out.push(this.event('message_delta', {
      delta: { stop_reason: toAnthropicStopReason(this.finishReason), stop_sequence: null },
      usage,
    }));
    out.push(this.event('message_stop', {}));
    return out;
  }

  emitError(message: string, errorType?: string, code?: string): string[] {
    this.failed = true;
    const safeTypes = new Set([
      'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
      'rate_limit_error', 'api_error', 'overloaded_error', 'request_too_large',
    ]);
    const type = errorType && safeTypes.has(errorType) ? errorType : 'api_error';
    return [this.event('error', {
      error: { type, message, ...(code ? { code } : {}) },
    })];
  }
}

/** OpenAI Responses SSE encoder for translated responses. */
export class ResponsesEncoder implements StreamEncoder {
  readonly protocol = 'openai-responses' as const;
  private started = false;
  private readonly id = randomId('resp_');
  private readonly createdAt = Math.floor(Date.now() / 1000);
  private sequence = 0;
  private usage: Usage = emptyUsage();
  private finishReason: StopReason = 'stop';
  private failed = false;
  private nextOutputIndex = 0;
  private active: {
    type: 'text' | 'reasoning';
    itemId: string;
    outputIndex: number;
    text: string;
  } | null = null;
  private readonly tools = new Map<number, { id: string; name: string; args: string }>();
  private readonly output: Record<string, unknown>[] = [];
  emittedVisible = false;

  constructor(private readonly requestedModel: string) {}

  private event(type: string, fields: Record<string, unknown>): string {
    return frame(type, { type, sequence_number: this.sequence++, ...fields });
  }

  private ensureStart(): string[] {
    if (this.started) return [];
    this.started = true;
    const stub = {
      id: this.id,
      object: 'response',
      created_at: this.createdAt,
      status: 'in_progress',
      error: null,
      incomplete_details: null,
      model: this.requestedModel,
      output: [],
      usage: null,
    };
    return [
      this.event('response.created', { response: stub }),
      this.event('response.in_progress', { response: stub }),
    ];
  }

  private closeActive(): string[] {
    if (!this.active) return [];
    const active = this.active;
    this.active = null;
    const out: string[] = [];
    let item: Record<string, unknown>;
    if (active.type === 'reasoning') {
      const summary = [{ type: 'summary_text', text: active.text }];
      out.push(this.event('response.reasoning_summary_text.done', {
        item_id: active.itemId, output_index: active.outputIndex, summary_index: 0, text: active.text,
      }));
      out.push(this.event('response.reasoning_summary_part.done', {
        item_id: active.itemId, output_index: active.outputIndex, summary_index: 0,
        part: { type: 'summary_text', text: active.text },
      }));
      item = { id: active.itemId, type: 'reasoning', status: 'completed', summary };
    } else {
      const part = { type: 'output_text', text: active.text, annotations: [] };
      out.push(this.event('response.output_text.done', {
        item_id: active.itemId, output_index: active.outputIndex, content_index: 0, text: active.text, logprobs: [],
      }));
      out.push(this.event('response.content_part.done', {
        item_id: active.itemId, output_index: active.outputIndex, content_index: 0, part,
      }));
      item = {
        id: active.itemId, type: 'message', status: 'completed', role: 'assistant', content: [part],
      };
    }
    out.push(this.event('response.output_item.done', { output_index: active.outputIndex, item }));
    this.output[active.outputIndex] = item;
    return out;
  }

  onEvent(event: IRStreamEvent): string[] {
    if (this.failed) return [];
    switch (event.type) {
      case 'start':
        return this.ensureStart();
      case 'text_delta': {
        if (!event.text) return [];
        const out = this.ensureStart();
        if (this.active?.type !== 'text') {
          out.push(...this.closeActive());
          this.active = {
            type: 'text',
            itemId: randomId('msg_'),
            outputIndex: this.nextOutputIndex++,
            text: '',
          };
          const active = this.active;
          out.push(this.event('response.output_item.added', {
            output_index: active.outputIndex,
            item: { id: active.itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
          }));
          out.push(this.event('response.content_part.added', {
            item_id: active.itemId, output_index: active.outputIndex, content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          }));
        }
        this.active!.text += event.text;
        this.emittedVisible = true;
        out.push(this.event('response.output_text.delta', {
          item_id: this.active!.itemId, output_index: this.active!.outputIndex, content_index: 0, delta: event.text,
        }));
        return out;
      }
      case 'reasoning_delta': {
        if (!event.text) return [];
        const out = this.ensureStart();
        if (this.active?.type !== 'reasoning') {
          out.push(...this.closeActive());
          this.active = {
            type: 'reasoning',
            itemId: randomId('rs_'),
            outputIndex: this.nextOutputIndex++,
            text: '',
          };
          const active = this.active;
          out.push(this.event('response.output_item.added', {
            output_index: active.outputIndex,
            item: { id: active.itemId, type: 'reasoning', status: 'in_progress', summary: [] },
          }));
          out.push(this.event('response.reasoning_summary_part.added', {
            item_id: active.itemId, output_index: active.outputIndex, summary_index: 0,
            part: { type: 'summary_text', text: '' },
          }));
        }
        this.active!.text += event.text;
        this.emittedVisible = true;
        out.push(this.event('response.reasoning_summary_text.delta', {
          item_id: this.active!.itemId, output_index: this.active!.outputIndex, summary_index: 0, delta: event.text,
        }));
        return out;
      }
      case 'signature_delta':
        return [];
      case 'tool_start': {
        const existing = this.tools.get(event.slot);
        if (!existing) {
          const id = event.id ?? randomId('call_');
          this.tools.set(event.slot, { id, name: event.name, args: '' });
        }
        return [];
      }
      case 'tool_delta': {
        const tool = this.tools.get(event.slot);
        if (tool) tool.args += event.delta;
        else this.tools.set(event.slot, { id: randomId('call_'), name: '', args: event.delta });
        return [];
      }
      case 'usage':
        addUsage(this.usage, event.usage);
        return [];
      case 'finish':
        this.finishReason = event.reason;
        return [];
      case 'error':
        return this.emitError(event.message, event.errorType, event.code);
      default:
        return [];
    }
  }

  end(): string[] {
    if (this.failed) return [];
    const out = this.ensureStart();
    out.push(...this.closeActive());
    for (const tool of this.tools.values()) {
      const outputIndex = this.nextOutputIndex++;
      const itemId = randomId('fc_');
      const callId = tool.id.startsWith('call_') ? tool.id : `call_${tool.id.replace(/^[a-z]+_/, '')}`;
      const args = tool.args || '{}';
      out.push(this.event('response.output_item.added', {
        output_index: outputIndex,
        item: { id: itemId, type: 'function_call', call_id: callId, name: tool.name, arguments: '', status: 'in_progress' },
      }));
      if (tool.args) {
        out.push(this.event('response.function_call_arguments.delta', {
          item_id: itemId, output_index: outputIndex, delta: args,
        }));
      }
      out.push(this.event('response.function_call_arguments.done', {
        item_id: itemId, output_index: outputIndex, arguments: args,
      }));
      const item = { id: itemId, type: 'function_call', call_id: callId, name: tool.name, arguments: args, status: 'completed' };
      out.push(this.event('response.output_item.done', { output_index: outputIndex, item }));
      this.output[outputIndex] = item;
      this.emittedVisible = true;
    }
    let reason: StopReason = this.finishReason;
    const hasTools = this.tools.size > 0;
    if (hasTools && reason === 'stop') reason = 'tool_calls';
    const incomplete = reason === 'length' || reason === 'content_filter';
    const usage = hasUsage(this.usage)
      ? responsesUsagePayload(this.usage)
      : { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 };
    const response = {
      id: this.id,
      object: 'response',
      created_at: this.createdAt,
      status: incomplete ? 'incomplete' : 'completed',
      error: null,
      incomplete_details: incomplete
        ? { reason: reason === 'length' ? 'max_output_tokens' : 'content_filter' }
        : null,
      model: this.requestedModel,
      output: this.output,
      usage,
    };
    const terminal = incomplete ? 'response.incomplete' : 'response.completed';
    out.push(this.event(terminal, { response }));
    return out;
  }

  emitError(message: string, errorType?: string, code?: string): string[] {
    this.failed = true;
    const errorCode = code ?? 'upstream_stream_error';
    const out: string[] = [];
    out.push(this.event('error', { code: errorCode, message, param: null }));
    out.push(this.event('response.failed', {
      response: {
        id: this.id,
        object: 'response',
        created_at: this.createdAt,
        status: 'failed',
        error: { code: errorCode, message },
        incomplete_details: null,
        model: this.requestedModel,
        output: this.output,
        usage: null,
      },
    }));
    return out;
  }
}

export function createEncoder(protocol: 'openai' | 'anthropic' | 'openai-responses', requestedModel: string, includeUsage: boolean): StreamEncoder {
  if (protocol === 'anthropic') return new AnthropicEncoder(requestedModel);
  if (protocol === 'openai-responses') return new ResponsesEncoder(requestedModel);
  return new ChatEncoder(requestedModel, includeUsage);
}

/** Used by tests and diagnostics: collect a final response from IR stream events. */
export function collectIRPreview(events: Iterable<IRStreamEvent>): Pick<IRFinalResponse, 'stopReason' | 'usage'> {
  let reason: StopReason = 'stop';
  let usage: Usage = emptyUsage();
  for (const event of events) {
    if (event.type === 'finish') reason = event.reason;
    if (event.type === 'usage') usage = mergeUsage(usage, event.usage);
  }
  return { stopReason: reason, usage };
}
