import type { IRFinalResponse, IRTextPart, IRThinkingPart, IRToolUsePart, StopReason } from './ir.js';
import { randomId, safeJsonParse, stringifyArguments } from './ir.js';
import type { Usage } from '../types.js';
import { hasUsage } from '../catalog/pricing.js';
import {
  anthropicUsagePayload,
  normalizeAnthropicUsage,
  normalizeOpenAIChatUsage,
  normalizeResponsesUsage,
  openAIUsagePayload,
  responsesUsagePayload,
} from './usage.js';

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function fromChatFinish(reason: unknown): StopReason {
  switch (reason) {
    case 'length': return 'length';
    case 'tool_calls':
    case 'function_call': return 'tool_calls';
    case 'content_filter': return 'content_filter';
    default: return 'stop';
  }
}

export function toChatFinishReason(reason: StopReason): string {
  switch (reason) {
    case 'length': return 'length';
    case 'tool_calls': return 'tool_calls';
    case 'content_filter': return 'content_filter';
    default: return 'stop';
  }
}

function fromAnthropicStop(reason: unknown): StopReason {
  switch (reason) {
    case 'max_tokens': return 'length';
    case 'tool_use': return 'tool_calls';
    case 'refusal': return 'content_filter';
    case 'stop_sequence': return 'stop_sequence';
    case 'pause_turn': return 'stop';
    default: return 'stop';
  }
}

export function toAnthropicStopReason(reason: StopReason): string {
  switch (reason) {
    case 'length': return 'max_tokens';
    case 'tool_calls': return 'tool_use';
    case 'content_filter': return 'refusal';
    case 'stop_sequence': return 'stop_sequence';
    default: return 'end_turn';
  }
}

function fromResponsesStatus(response: Record<string, unknown>, hasTools: boolean): StopReason {
  const status = str(response.status);
  if (status === 'incomplete') {
    const details = isObj(response.incomplete_details) ? response.incomplete_details : {};
    if (details.reason === 'max_output_tokens') return 'length';
    if (details.reason === 'content_filter') return 'content_filter';
    return 'length';
  }
  if (status === 'failed') return 'error';
  return hasTools ? 'tool_calls' : 'stop';
}

function chatMessageParts(message: Record<string, unknown>): IRFinalResponse['content'] {
  const content: IRFinalResponse['content'] = [];
  const reasoning = str(message.reasoning_content) ?? str(message.reasoning);
  if (reasoning) content.push({ type: 'thinking', text: reasoning });
  if (typeof message.content === 'string') {
    if (message.content !== '') content.push({ type: 'text', text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === 'string') content.push({ type: 'text', text: part });
      else if (isObj(part)) {
        const text = str(part.text);
        if (text) content.push({ type: 'text', text });
        else if (str(part.refusal)) content.push({ type: 'text', text: str(part.refusal)! });
      }
    }
  }
  if (str(message.refusal)) {
    const refusal = str(message.refusal)!;
    if (refusal) content.push({ type: 'text', text: refusal });
  }
  for (const call of arr(message.tool_calls)) {
    if (!isObj(call)) continue;
    const fn = isObj(call.function) ? call.function : {};
    const name = str(fn.name);
    if (!name) continue;
    const args = typeof fn.arguments === 'string' ? safeJsonParse(fn.arguments, {}) : (fn.arguments ?? {});
    content.push({ type: 'tool_use', id: str(call.id) ?? randomId('call_'), name, input: args });
  }
  if (isObj(message.function_call)) {
    const name = str(message.function_call.name);
    if (name) {
      const args = message.function_call.arguments;
      content.push({
        type: 'tool_use',
        id: randomId('call_'),
        name,
        input: typeof args === 'string' ? safeJsonParse(args, {}) : (args ?? {}),
      });
    }
  }
  return content;
}

export function parseOpenAIChatResponse(raw: unknown): IRFinalResponse {
  if (!isObj(raw)) throw new Error('OpenAI-compatible upstream returned a non-object JSON response');
  const choices = arr(raw.choices);
  const choice = isObj(choices[0]) ? choices[0] : {};
  const message = isObj(choice.message) ? choice.message : {};
  const content = chatMessageParts(message);
  const hasToolUse = content.some((part) => part.type === 'tool_use');
  const rawReason = str(choice.finish_reason);
  return {
    ...(str(raw.id) ? { id: str(raw.id) } : {}),
    ...(str(raw.model) ? { model: str(raw.model) } : {}),
    content,
    stopReason: hasToolUse && (rawReason === 'tool_calls' || rawReason === 'function_call' || rawReason === null || rawReason === undefined || rawReason === 'stop')
      ? 'tool_calls'
      : fromChatFinish(rawReason),
    stopSequence: null,
    usage: normalizeOpenAIChatUsage(raw.usage),
  };
}

export function parseAnthropicResponse(raw: unknown): IRFinalResponse {
  if (!isObj(raw)) throw new Error('Anthropic upstream returned a non-object JSON response');
  const content: IRFinalResponse['content'] = [];
  for (const rawBlock of arr(raw.content)) {
    if (!isObj(rawBlock)) continue;
    const type = str(rawBlock.type);
    if (type === 'text') {
      const text = str(rawBlock.text);
      if (text) content.push({ type: 'text', text });
    } else if (type === 'thinking') {
      const text = str(rawBlock.thinking);
      if (text) content.push({ type: 'thinking', text, ...(str(rawBlock.signature) ? { signature: str(rawBlock.signature) } : {}) });
    } else if (type === 'tool_use') {
      const name = str(rawBlock.name);
      if (name) {
        content.push({
          type: 'tool_use',
          id: str(rawBlock.id) ?? randomId('toolu_'),
          name,
          input: rawBlock.input ?? {},
        });
      }
    }
  }
  return {
    ...(str(raw.id) ? { id: str(raw.id) } : {}),
    ...(str(raw.model) ? { model: str(raw.model) } : {}),
    content,
    stopReason: fromAnthropicStop(raw.stop_reason),
    stopSequence: str(raw.stop_sequence) ?? null,
    usage: normalizeAnthropicUsage(raw.usage),
  };
}

function responsesReasoningText(item: Record<string, unknown>): string {
  const chunks: string[] = [];
  for (const part of [...arr(item.summary), ...arr(item.content)]) {
    if (typeof part === 'string') chunks.push(part);
    else if (isObj(part) && typeof part.text === 'string') chunks.push(part.text);
  }
  if (chunks.length === 0 && typeof item.text === 'string') chunks.push(item.text);
  return chunks.join('\n');
}

export function responsesOutputToContent(output: unknown): IRFinalResponse['content'] {
  const content: IRFinalResponse['content'] = [];
  for (const rawItem of arr(output)) {
    if (!isObj(rawItem)) continue;
    const type = str(rawItem.type);
    if (type === 'message') {
      for (const part of arr(rawItem.content)) {
        if (!isObj(part)) continue;
        if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
          if (part.text) content.push({ type: 'text', text: part.text });
        } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
          content.push({ type: 'text', text: part.refusal });
        }
      }
    } else if (type === 'reasoning') {
      const text = responsesReasoningText(rawItem);
      if (text) content.push({ type: 'thinking', text });
    } else if (type === 'function_call') {
      const name = str(rawItem.name);
      if (name) {
        const args = rawItem.arguments;
        content.push({
          type: 'tool_use',
          id: str(rawItem.call_id) ?? str(rawItem.id) ?? randomId('call_'),
          name,
          input: typeof args === 'string' ? safeJsonParse(args, {}) : (args ?? {}),
        });
      }
    }
  }
  return content;
}

export function parseResponsesResponse(raw: unknown): IRFinalResponse {
  if (!isObj(raw)) throw new Error('Responses upstream returned a non-object JSON response');
  const content = responsesOutputToContent(raw.output);
  const hasTools = content.some((part) => part.type === 'tool_use');
  return {
    ...(str(raw.id) ? { id: str(raw.id) } : {}),
    ...(str(raw.model) ? { model: str(raw.model) } : {}),
    content,
    stopReason: fromResponsesStatus(raw, hasTools),
    stopSequence: null,
    usage: normalizeResponsesUsage(raw.usage),
  };
}

export function extractNativeUsage(protocol: 'openai' | 'anthropic' | 'openai-responses', raw: unknown): Usage {
  if (protocol === 'anthropic') return normalizeAnthropicUsage(isObj(raw) ? raw.usage : null);
  if (protocol === 'openai-responses') return normalizeResponsesUsage(isObj(raw) ? raw.usage : null);
  return normalizeOpenAIChatUsage(isObj(raw) ? raw.usage : null);
}

export function encodeOpenAIChatResponse(final: IRFinalResponse, requestedModel: string): Record<string, unknown> {
  const texts = final.content.filter((p): p is IRTextPart => p.type === 'text').map((p) => p.text).join('');
  const reasoning = final.content.filter((p): p is IRThinkingPart => p.type === 'thinking').map((p) => p.text).join('\n');
  const tools = final.content.filter((p): p is IRToolUsePart => p.type === 'tool_use');
  const message: Record<string, unknown> = { role: 'assistant', content: texts !== '' ? texts : (tools.length > 0 ? null : '') };
  if (reasoning) message.reasoning_content = reasoning;
  if (tools.length > 0) {
    message.tool_calls = tools.map((tool) => ({
      id: tool.id,
      type: 'function',
      function: { name: tool.name, arguments: stringifyArguments(tool.input) },
    }));
  }
  const response: Record<string, unknown> = {
    id: final.id?.startsWith('chatcmpl') ? final.id : randomId('chatcmpl-'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: toChatFinishReason(final.stopReason), logprobs: null }],
  };
  if (hasUsage(final.usage)) response.usage = openAIUsagePayload(final.usage);
  return response;
}

export function encodeAnthropicResponse(final: IRFinalResponse, requestedModel: string): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  for (const part of final.content) {
    if (part.type === 'thinking') {
      content.push({ type: 'thinking', thinking: part.text, signature: part.signature ?? '' });
    } else if (part.type === 'text') {
      content.push({ type: 'text', text: part.text });
    } else if (part.type === 'tool_use') {
      content.push({
        type: 'tool_use',
        id: part.id.startsWith('toolu_') ? part.id : `toolu_${part.id.replace(/^[a-z]+_/, '')}`,
        name: part.name,
        input: isObj(part.input) ? part.input : { value: part.input },
      });
    }
  }
  return {
    id: final.id?.startsWith('msg_') ? final.id : randomId('msg_'),
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content,
    stop_reason: toAnthropicStopReason(final.stopReason),
    stop_sequence: final.stopSequence ?? null,
    usage: anthropicUsagePayload(final.usage),
  };
}

export function encodeResponsesResponse(final: IRFinalResponse, requestedModel: string): Record<string, unknown> {
  const output: Record<string, unknown>[] = [];
  let textBuffer: string[] = [];
  const flushText = (): void => {
    if (textBuffer.length === 0) return;
    output.push({
      id: randomId('msg_'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: textBuffer.join(''), annotations: [] }],
    });
    textBuffer = [];
  };
  for (const part of final.content) {
    if (part.type === 'text') {
      textBuffer.push(part.text);
      continue;
    }
    flushText();
    if (part.type === 'thinking') {
      output.push({
        id: randomId('rs_'),
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: part.text }],
      });
    } else if (part.type === 'tool_use') {
      output.push({
        id: randomId('fc_'),
        type: 'function_call',
        status: 'completed',
        call_id: part.id,
        name: part.name,
        arguments: stringifyArguments(part.input),
      });
    }
  }
  flushText();
  const incomplete = final.stopReason === 'length' || final.stopReason === 'content_filter';
  return {
    id: final.id?.startsWith('resp_') ? final.id : randomId('resp_'),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: incomplete ? 'incomplete' : 'completed',
    error: null,
    incomplete_details: incomplete
      ? { reason: final.stopReason === 'length' ? 'max_output_tokens' : 'content_filter' }
      : null,
    model: requestedModel,
    output,
    output_text: final.content.filter((p): p is IRTextPart => p.type === 'text').map((p) => p.text).join(''),
    usage: hasUsage(final.usage) ? responsesUsagePayload(final.usage) : null,
  };
}

export function finishReasonForResponses(final: IRFinalResponse, hasTools: boolean): StopReason {
  if (final.stopReason === 'error') return 'error';
  if (final.stopReason === 'length' || final.stopReason === 'content_filter') return final.stopReason;
  return hasTools ? 'tool_calls' : 'stop';
}
