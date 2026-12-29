import type { IRImagePart, IRMessage, IRRequest, IRTool, IRToolChoice, StopReason } from './ir.js';
import { TranslationError, newIRRequest, safeJsonParse, stringifyArguments } from './ir.js';

type Obj = Record<string, unknown>;
function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function appendSystem(ir: IRRequest, text: string): void {
  if (!text) return;
  ir.system = ir.system ? `${ir.system}\n\n${text}` : text;
}

function pushMessage(ir: IRRequest, role: 'user' | 'assistant', content: IRMessage['content']): void {
  if (content.length === 0) return;
  const last = ir.messages[ir.messages.length - 1];
  if (last && last.role === role) {
    // Consecutive tool results / reasoning + tool call items represent one turn.
    last.content.push(...content);
    return;
  }
  ir.messages.push({ role, content });
}

function dataUrlToImage(url: string, detail?: string): IRImagePart {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (match) {
    return {
      type: 'image',
      mediaType: match[1] ?? 'application/octet-stream',
      data: match[2] ?? '',
      ...(detail ? { detail } : {}),
    };
  }
  return { type: 'image', url, ...(detail ? { detail } : {}) };
}

function imageToUrl(part: Pick<IRImagePart, 'url' | 'mediaType' | 'data'>): string {
  if (part.url) return part.url;
  if (part.data !== undefined) return `data:${part.mediaType ?? 'application/octet-stream'};base64,${part.data}`;
  return '';
}

function parseOpenAIContent(content: unknown, role: 'user' | 'assistant', ir: IRRequest): IRMessage['content'] {
  const result: IRMessage['content'] = [];
  if (typeof content === 'string') {
    if (content !== '') result.push({ type: 'text', text: content });
    return result;
  }
  if (!Array.isArray(content)) return result;
  for (const raw of content) {
    if (typeof raw === 'string') {
      if (raw !== '') result.push({ type: 'text', text: raw });
      continue;
    }
    if (!isObj(raw)) continue;
    const type = str(raw.type);
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      const text = str(raw.text);
      if (text) result.push({ type: 'text', text });
    } else if (type === 'refusal') {
      const text = str(raw.refusal);
      if (text) result.push({ type: 'text', text });
    } else if (type === 'image_url') {
      const image = raw.image_url;
      const url = typeof image === 'string' ? image : isObj(image) ? str(image.url) : undefined;
      const detail = isObj(image) ? str(image.detail) : undefined;
      if (url) result.push(dataUrlToImage(url, detail));
      else ir.warnings.push('Ignored an image_url part without a URL');
    } else if (type === 'input_image' || type === 'image') {
      const url = str(raw.image_url) ?? str(raw.url);
      if (url) result.push(dataUrlToImage(url, str(raw.detail)));
      else ir.warnings.push('Ignored an image part without a URL');
    } else {
      ir.warnings.push(`Ignored unsupported ${role} content part type "${type ?? 'unknown'}"`);
    }
  }
  return result;
}

function parseToolChoice(value: unknown): IRToolChoice | undefined {
  if (typeof value === 'string') {
    if (value === 'auto' || value === 'none' || value === 'required' || value === 'any') {
      return value === 'any' ? 'required' : value;
    }
    return undefined;
  }
  if (!isObj(value)) return undefined;
  const fn = isObj(value.function) ? value.function : undefined;
  const name = str(value.name) ?? (fn ? str(fn.name) : undefined);
  if ((value.type === 'function' || value.type === 'tool') && name) return { name };
  return undefined;
}

function parseOutputFormat(value: unknown): IRRequest['outputFormat'] {
  if (!isObj(value)) return undefined;
  if (value.type === 'json_object') return { type: 'json_object' };
  if (value.type === 'json_schema') {
    const nested = isObj(value.json_schema) ? value.json_schema : value;
    return {
      type: 'json_schema',
      ...(str(nested.name) ? { name: str(nested.name) } : {}),
      ...(isObj(nested.schema) ? { schema: nested.schema } : {}),
      ...(typeof nested.strict === 'boolean' ? { strict: nested.strict } : {}),
    };
  }
  return undefined;
}

export function reasoningEffortFromRequest(body: Obj): IRRequest['reasoning'] {
  const direct = str(body.reasoning_effort);
  if (direct) return { effort: direct, enabled: direct !== 'none' };
  if (isObj(body.reasoning)) {
    const effort = str(body.reasoning.effort);
    const enabled = bool(body.reasoning.enabled);
    const maxTokens = num(body.reasoning.max_tokens);
    if (effort || enabled !== undefined || maxTokens !== undefined) {
      return {
        ...(effort ? { effort } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(maxTokens !== undefined ? { budgetTokens: maxTokens } : {}),
      };
    }
  }
  return undefined;
}

export function parseOpenAIChatRequest(body: Obj, model: string): IRRequest {
  const ir = newIRRequest(model, body.stream === true);
  ir.maxTokens = num(body.max_tokens) ?? num(body.max_completion_tokens);
  ir.temperature = num(body.temperature);
  ir.topP = num(body.top_p);
  if (typeof body.stop === 'string') ir.stopSequences = [body.stop];
  else if (Array.isArray(body.stop)) ir.stopSequences = body.stop.filter((s): s is string => typeof s === 'string');
  ir.seed = num(body.seed);
  ir.user = str(body.user);
  ir.parallelToolCalls = bool(body.parallel_tool_calls);
  ir.reasoning = reasoningEffortFromRequest(body);
  ir.outputFormat = parseOutputFormat(body.response_format);
  ir.toolChoice = parseToolChoice(body.tool_choice);

  for (const rawTool of arr(body.tools)) {
    if (!isObj(rawTool)) continue;
    const fn = isObj(rawTool.function) ? rawTool.function : rawTool;
    if (rawTool.type !== undefined && rawTool.type !== 'function') {
      ir.warnings.push(`Ignored unsupported tool type "${String(rawTool.type)}"`);
      continue;
    }
    const name = str(fn.name);
    if (!name) continue;
    ir.tools.push({
      name,
      ...(str(fn.description) ? { description: str(fn.description) } : {}),
      inputSchema: isObj(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
      ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
    });
  }

  for (const raw of arr(body.messages)) {
    if (!isObj(raw)) continue;
    const role = str(raw.role);
    if (role === 'system' || role === 'developer') {
      const parts = parseOpenAIContent(raw.content, 'user', ir);
      appendSystem(ir, parts.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('\n'));
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const contentParts = parseOpenAIContent(raw.content, 'user', ir);
      const text = contentParts.map((p) => (p.type === 'text' ? p.text : '[non-text tool output omitted]')).join('\n');
      const toolUseId = str(raw.tool_call_id) ?? str(raw.name) ?? 'unknown_tool_call';
      pushMessage(ir, 'user', [{ type: 'tool_result', toolUseId, content: text }]);
      continue;
    }
    if (role === 'assistant') {
      const parts: IRMessage['content'] = [];
      const reasoning = str(raw.reasoning_content) ?? str(raw.reasoning);
      if (reasoning) parts.push({ type: 'thinking', text: reasoning });
      parts.push(...parseOpenAIContent(raw.content, 'assistant', ir));
      for (const rawCall of arr(raw.tool_calls)) {
        if (!isObj(rawCall)) continue;
        const fn = isObj(rawCall.function) ? rawCall.function : {};
        const name = str(fn.name);
        if (!name) continue;
        const rawArgs = fn.arguments;
        const input = typeof rawArgs === 'string' ? safeJsonParse(rawArgs, {}) : (rawArgs ?? {});
        parts.push({
          type: 'tool_use',
          id: str(rawCall.id) ?? `call_${parts.length}`,
          name,
          input,
        });
      }
      if (isObj(raw.function_call)) {
        const name = str(raw.function_call.name);
        if (name) {
          const rawArgs = raw.function_call.arguments;
          parts.push({
            type: 'tool_use',
            id: `call_${parts.length}`,
            name,
            input: typeof rawArgs === 'string' ? safeJsonParse(rawArgs, {}) : (rawArgs ?? {}),
          });
        }
      }
      pushMessage(ir, 'assistant', parts);
      continue;
    }
    if (role === 'user') {
      pushMessage(ir, 'user', parseOpenAIContent(raw.content, 'user', ir));
    }
  }
  return ir;
}

function parseAnthropicImage(block: Obj, ir: IRRequest): IRImagePart | null {
  const source = isObj(block.source) ? block.source : {};
  if (source.type === 'base64') {
    return {
      type: 'image',
      mediaType: str(source.media_type) ?? 'image/png',
      data: str(source.data) ?? '',
    };
  }
  if (source.type === 'url' && str(source.url)) {
    return { type: 'image', url: str(source.url) };
  }
  ir.warnings.push(`Ignored unsupported Anthropic image source "${String(source.type ?? 'unknown')}"`);
  return null;
}

export function parseAnthropicRequest(body: Obj, model: string): IRRequest {
  const ir = newIRRequest(model, body.stream === true);
  ir.maxTokens = num(body.max_tokens);
  ir.temperature = num(body.temperature);
  ir.topP = num(body.top_p);
  ir.topK = num(body.top_k);
  if (Array.isArray(body.stop_sequences)) {
    ir.stopSequences = body.stop_sequences.filter((s): s is string => typeof s === 'string');
  }
  if (typeof body.system === 'string') appendSystem(ir, body.system);
  else if (Array.isArray(body.system)) {
    const texts = body.system
      .filter((b): b is Obj => isObj(b) && b.type === 'text')
      .map((b) => str(b.text) ?? '')
      .filter(Boolean);
    appendSystem(ir, texts.join('\n\n'));
  }
  if (isObj(body.metadata) && str(body.metadata.user_id)) ir.user = str(body.metadata.user_id);
  ir.parallelToolCalls = isObj(body.tool_choice) && body.tool_choice.disable_parallel_tool_use === true ? false : undefined;
  if (isObj(body.thinking)) {
    if (body.thinking.type === 'enabled') {
      ir.reasoning = { enabled: true, ...(num(body.thinking.budget_tokens) !== undefined ? { budgetTokens: num(body.thinking.budget_tokens) } : {}) };
    } else if (body.thinking.type === 'disabled') {
      ir.reasoning = { enabled: false };
    } else if (body.thinking.type === 'adaptive') {
      ir.reasoning = { enabled: true };
    }
  }
  if (isObj(body.output_config) && str(body.output_config.effort)) {
    ir.reasoning = { ...(ir.reasoning ?? {}), effort: str(body.output_config.effort) };
  }
  ir.toolChoice = parseToolChoice(body.tool_choice);
  for (const rawTool of arr(body.tools)) {
    if (!isObj(rawTool)) continue;
    const type = str(rawTool.type);
    if (type && type !== 'custom' && type !== 'function') {
      ir.warnings.push(`Ignored unsupported Anthropic tool type "${type}"`);
      continue;
    }
    const name = str(rawTool.name);
    if (!name) continue;
    ir.tools.push({
      name,
      ...(str(rawTool.description) ? { description: str(rawTool.description) } : {}),
      inputSchema: isObj(rawTool.input_schema) ? rawTool.input_schema : { type: 'object', properties: {} },
    });
  }
  for (const raw of arr(body.messages)) {
    if (!isObj(raw)) continue;
    const role = raw.role === 'assistant' ? 'assistant' : raw.role === 'user' ? 'user' : null;
    if (!role) continue;
    const parts: IRMessage['content'] = [];
    if (typeof raw.content === 'string') {
      if (raw.content !== '') parts.push({ type: 'text', text: raw.content });
    } else if (Array.isArray(raw.content)) {
      for (const rawBlock of raw.content) {
        if (!isObj(rawBlock)) continue;
        const type = str(rawBlock.type);
        if (type === 'text') {
          if (typeof rawBlock.text === 'string') parts.push({ type: 'text', text: rawBlock.text });
        } else if (type === 'image') {
          const image = parseAnthropicImage(rawBlock, ir);
          if (image) parts.push(image);
        } else if (type === 'tool_use' || type === 'server_tool_use') {
          const name = str(rawBlock.name);
          if (!name) continue;
          parts.push({
            type: 'tool_use',
            id: str(rawBlock.id) ?? `toolu_${parts.length}`,
            name,
            input: rawBlock.input ?? {},
          });
        } else if (type === 'tool_result') {
          const inner = rawBlock.content;
          let text = '';
          if (typeof inner === 'string') text = inner;
          else if (Array.isArray(inner)) {
            text = inner
              .filter((b): b is Obj => isObj(b) && b.type === 'text')
              .map((b) => str(b.text) ?? '')
              .join('\n');
            if (inner.some((b) => isObj(b) && b.type !== 'text' && b.type !== 'tool_result')) {
              ir.warnings.push('Non-text content inside a tool_result was flattened to text');
            }
          }
          parts.push({
            type: 'tool_result',
            toolUseId: str(rawBlock.tool_use_id) ?? 'unknown_tool_call',
            content: text,
            ...(rawBlock.is_error === true ? { isError: true } : {}),
          });
        } else if (type === 'thinking') {
          const signature = str(rawBlock.signature);
          parts.push({
            type: 'thinking',
            text: str(rawBlock.thinking) ?? '',
            ...(signature ? { signature } : {}),
          });
        } else if (type === 'redacted_thinking') {
          ir.warnings.push('Opaque redacted_thinking blocks cannot be translated to another protocol and were omitted');
        } else {
          ir.warnings.push(`Ignored unsupported Anthropic content block "${type ?? 'unknown'}"`);
        }
      }
    }
    pushMessage(ir, role, parts);
  }
  return ir;
}

function parseResponsesContent(content: unknown, role: 'user' | 'assistant', ir: IRRequest): IRMessage['content'] {
  const result: IRMessage['content'] = [];
  if (typeof content === 'string') {
    if (content !== '') result.push({ type: 'text', text: content });
    return result;
  }
  if (!Array.isArray(content)) return result;
  for (const raw of content) {
    if (typeof raw === 'string') {
      if (raw !== '') result.push({ type: 'text', text: raw });
      continue;
    }
    if (!isObj(raw)) continue;
    const type = str(raw.type);
    if (type === 'input_text' || type === 'output_text' || type === 'text' || type === 'summary_text' || type === 'reasoning_text') {
      const text = str(raw.text);
      if (text) {
        if (type === 'reasoning_text' || type === 'summary_text') result.push({ type: 'thinking', text });
        else result.push({ type: 'text', text });
      }
    } else if (type === 'refusal') {
      const text = str(raw.refusal);
      if (text) result.push({ type: 'text', text });
    } else if (type === 'input_image' || type === 'image_url') {
      const url = typeof raw.image_url === 'string' ? raw.image_url : isObj(raw.image_url) ? str(raw.image_url.url) : str(raw.url);
      if (url) result.push(dataUrlToImage(url, str(raw.detail)));
      else ir.warnings.push('Ignored an input_image without a URL');
    } else if (type === 'input_file') {
      ir.warnings.push('Ignored unsupported input_file content; file inputs are not translated');
    } else if (type) {
      ir.warnings.push(`Ignored unsupported Responses content part "${type}"`);
    }
  }
  return result;
}

function reasoningItemText(item: Obj): string {
  const chunks: string[] = [];
  for (const raw of [...arr(item.summary), ...arr(item.content)]) {
    if (typeof raw === 'string') chunks.push(raw);
    else if (isObj(raw)) {
      const text = str(raw.text);
      if (text) chunks.push(text);
    }
  }
  if (chunks.length === 0 && typeof item.text === 'string') chunks.push(item.text);
  return chunks.join('\n');
}

export function parseResponsesRequest(body: Obj, model: string): IRRequest {
  const ir = newIRRequest(model, body.stream === true);
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    throw new TranslationError(
      'previous_response_id refers to server-side state on an OpenAI Responses upstream and cannot be translated to another protocol. Send the full conversation input, or use a native openai-responses provider.',
      'unsupported_responses_state',
    );
  }
  if (body.background === true) {
    throw new TranslationError('background Responses requests can only be sent to a native openai-responses upstream', 'unsupported_responses_background');
  }
  if (typeof body.instructions === 'string') appendSystem(ir, body.instructions);
  ir.maxTokens = num(body.max_output_tokens) ?? num(body.max_tokens);
  ir.temperature = num(body.temperature);
  ir.topP = num(body.top_p);
  ir.user = str(body.user);
  ir.parallelToolCalls = bool(body.parallel_tool_calls);
  ir.toolChoice = parseToolChoice(body.tool_choice);
  if (isObj(body.reasoning)) {
    const effort = str(body.reasoning.effort);
    const enabled = effort === 'none' ? false : effort !== undefined ? true : undefined;
    ir.reasoning = {
      ...(effort ? { effort } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    };
  }
  if (isObj(body.text) && isObj(body.text.format)) ir.outputFormat = parseOutputFormat(body.text.format);
  if (isObj(body.metadata)) {
    const metadata: Record<string, string> = {};
    for (const [key, value] of Object.entries(body.metadata)) {
      if (typeof value === 'string') metadata[key] = value;
    }
    if (Object.keys(metadata).length > 0) ir.metadata = metadata;
  }
  for (const rawTool of arr(body.tools)) {
    if (!isObj(rawTool)) continue;
    const type = str(rawTool.type) ?? 'function';
    if (type !== 'function') {
      throw new TranslationError(
        `Responses built-in tool "${type}" is executed by the upstream and cannot be translated to another protocol. Use an openai-responses provider or remove the tool.`,
        'unsupported_builtin_tool',
      );
    }
    const fn = isObj(rawTool.function) ? rawTool.function : rawTool;
    const name = str(fn.name);
    if (!name) continue;
    ir.tools.push({
      name,
      ...(str(fn.description) ? { description: str(fn.description) } : {}),
      inputSchema: isObj(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
      ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
    });
  }
  if (typeof body.input === 'string') {
    pushMessage(ir, 'user', [{ type: 'text', text: body.input }]);
  } else {
    for (const raw of arr(body.input)) {
      if (typeof raw === 'string') {
        pushMessage(ir, 'user', [{ type: 'text', text: raw }]);
        continue;
      }
      if (!isObj(raw)) continue;
      const type = str(raw.type);
      if (type === 'function_call') {
        const name = str(raw.name);
        if (!name) continue;
        const args = raw.arguments;
        pushMessage(ir, 'assistant', [{
          type: 'tool_use',
          id: str(raw.call_id) ?? str(raw.id) ?? `call_${ir.messages.length}`,
          name,
          input: typeof args === 'string' ? safeJsonParse(args, {}) : (args ?? {}),
        }]);
        continue;
      }
      if (type === 'function_call_output') {
        const output = raw.output;
        const text = typeof output === 'string' ? output : JSON.stringify(output ?? '');
        pushMessage(ir, 'user', [{
          type: 'tool_result',
          toolUseId: str(raw.call_id) ?? 'unknown_tool_call',
          content: text,
        }]);
        continue;
      }
      if (type === 'reasoning') {
        const text = reasoningItemText(raw);
        if (text) pushMessage(ir, 'assistant', [{ type: 'thinking', text }]);
        continue;
      }
      const role = str(raw.role);
      if (role === 'system' || role === 'developer') {
        const parts = parseResponsesContent(raw.content, 'user', ir);
        appendSystem(ir, parts.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('\n'));
      } else if (role === 'assistant') {
        pushMessage(ir, 'assistant', parseResponsesContent(raw.content, 'assistant', ir));
      } else if (role === 'user' || type === 'message') {
        pushMessage(ir, 'user', parseResponsesContent(raw.content, 'user', ir));
      } else if (type && type !== 'message') {
        ir.warnings.push(`Ignored unsupported Responses input item "${type}"`);
      }
    }
  }
  return ir;
}

export interface BuildOptions {
  maxTokensField?: string;
  includeStreamUsage?: boolean;
}

function effortToBudget(effort: string | undefined): number | undefined {
  switch ((effort ?? '').toLowerCase()) {
    case 'minimal': return 1024;
    case 'low': return 2048;
    case 'medium': return 4096;
    case 'high': return 8192;
    case 'xhigh': return 16384;
    case 'max': return 32000;
    default: return undefined;
  }
}

function budgetToEffort(budget: number | undefined): string | undefined {
  if (budget === undefined) return undefined;
  if (budget <= 2048) return 'low';
  if (budget <= 6144) return 'medium';
  if (budget <= 12288) return 'high';
  if (budget <= 24576) return 'xhigh';
  return 'high';
}

function chatImageUrl(part: IRImagePart): string {
  return part.url ?? imageToUrl(part);
}

export function buildOpenAIChatRequest(ir: IRRequest, model: string, options: BuildOptions = {}): Obj {
  const messages: Obj[] = [];
  if (ir.system) messages.push({ role: 'system', content: ir.system });
  for (const msg of ir.messages) {
    if (msg.role === 'assistant') {
      const texts: string[] = [];
      const thoughts: string[] = [];
      const toolCalls: Obj[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') texts.push(part.text);
        else if (part.type === 'thinking') thoughts.push(part.text);
        else if (part.type === 'tool_use') {
          toolCalls.push({
            id: part.id,
            type: 'function',
            function: { name: part.name, arguments: stringifyArguments(part.input) },
          });
        } else if (part.type === 'image') {
          ir.warnings.push('Assistant image parts are not supported by Chat Completions and were omitted');
        }
      }
      const assistant: Obj = { role: 'assistant' };
      const text = texts.join('');
      if (text !== '') assistant.content = text;
      else assistant.content = toolCalls.length > 0 ? null : '';
      if (thoughts.length > 0) assistant.reasoning_content = thoughts.join('\n');
      if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
      messages.push(assistant);
    } else {
      const contentParts: Obj[] = [];
      for (const part of msg.content) {
        if (part.type === 'tool_result') {
          messages.push({ role: 'tool', tool_call_id: part.toolUseId, content: part.content });
        } else if (part.type === 'text') {
          contentParts.push({ type: 'text', text: part.text });
        } else if (part.type === 'image') {
          const url = chatImageUrl(part);
          if (url) contentParts.push({ type: 'image_url', image_url: { url, ...(part.detail ? { detail: part.detail } : {}) } });
        }
      }
      if (contentParts.length === 1 && contentParts[0]?.type === 'text') {
        messages.push({ role: 'user', content: contentParts[0].text });
      } else if (contentParts.length > 0) {
        messages.push({ role: 'user', content: contentParts });
      }
    }
  }
  const body: Obj = { model, messages, stream: ir.stream };
  if (ir.stream && options.includeStreamUsage !== false) body.stream_options = { include_usage: true };
  if (ir.maxTokens !== undefined) {
    body[options.maxTokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens'] = ir.maxTokens;
  }
  if (ir.temperature !== undefined) body.temperature = ir.temperature;
  if (ir.topP !== undefined) body.top_p = ir.topP;
  if (ir.stopSequences && ir.stopSequences.length > 0) body.stop = ir.stopSequences.length === 1 ? ir.stopSequences[0] : ir.stopSequences;
  if (ir.seed !== undefined) body.seed = ir.seed;
  if (ir.user) body.user = ir.user;
  if (ir.tools.length > 0) {
    body.tools = ir.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.inputSchema,
        ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
      },
    }));
  }
  if (ir.toolChoice !== undefined) {
    if (typeof ir.toolChoice === 'string') body.tool_choice = ir.toolChoice;
    else body.tool_choice = { type: 'function', function: { name: ir.toolChoice.name } };
  }
  if (ir.parallelToolCalls !== undefined) body.parallel_tool_calls = ir.parallelToolCalls;
  if (ir.reasoning) {
    if (ir.reasoning.enabled === false) {
      // Omit the field for automatic/non-reasoning behavior.
    } else {
      const effort = ir.reasoning.effort ?? budgetToEffort(ir.reasoning.budgetTokens) ?? (ir.reasoning.enabled ? 'medium' : undefined);
      if (effort) body.reasoning_effort = effort;
    }
  }
  if (ir.outputFormat) {
    body.response_format = ir.outputFormat.type === 'json_object'
      ? { type: 'json_object' }
      : {
          type: 'json_schema',
          json_schema: {
            name: ir.outputFormat.name ?? 'response',
            schema: ir.outputFormat.schema ?? { type: 'object' },
            ...(ir.outputFormat.strict !== undefined ? { strict: ir.outputFormat.strict } : {}),
          },
        };
  }
  return body;
}

function anthropicImageBlock(part: IRImagePart): Obj | null {
  if (part.data !== undefined) {
    return {
      type: 'image',
      source: { type: 'base64', media_type: part.mediaType ?? 'image/png', data: part.data },
    };
  }
  if (part.url?.startsWith('data:')) {
    const parsed = dataUrlToImage(part.url);
    if (parsed.data !== undefined) {
      return {
        type: 'image',
        source: { type: 'base64', media_type: parsed.mediaType ?? 'image/png', data: parsed.data },
      };
    }
  }
  if (part.url) return { type: 'image', source: { type: 'url', url: part.url } };
  return null;
}

export function buildAnthropicRequest(ir: IRRequest, model: string): Obj {
  const messages: Obj[] = [];
  for (const msg of ir.messages) {
    const blocks: Obj[] = [];
    for (const part of msg.content) {
      if (part.type === 'text') blocks.push({ type: 'text', text: part.text });
      else if (part.type === 'image') {
        const image = anthropicImageBlock(part);
        if (image) blocks.push(image);
        else ir.warnings.push('Ignored an image without data or URL');
      } else if (part.type === 'thinking') {
        // Anthropic requires a real signature when replaying thinking history.
        // OpenAI reasoning_content has none, so sending a forged/empty signature
        // would make the upstream reject the request. Keep signed blocks only.
        if (part.signature) blocks.push({ type: 'thinking', thinking: part.text, signature: part.signature });
        else ir.warnings.push('Omitted unsigned reasoning history when targeting Anthropic (signatures cannot be synthesized)');
      } else if (part.type === 'tool_use') {
        blocks.push({
          type: 'tool_use',
          id: part.id,
          name: part.name,
          input: isObj(part.input) ? part.input : { value: part.input },
        });
      } else if (part.type === 'tool_result') {
        blocks.push({
          type: 'tool_result',
          tool_use_id: part.toolUseId,
          content: part.content,
          ...(part.isError ? { is_error: true } : {}),
        });
      }
    }
    if (blocks.length > 0) messages.push({ role: msg.role, content: blocks });
  }

  let maxTokens = ir.maxTokens ?? 4096;
  let thinking: Obj | undefined;
  if (ir.reasoning && ir.reasoning.enabled !== false) {
    const budget = ir.reasoning.budgetTokens
      ?? effortToBudget(ir.reasoning.effort)
      ?? (ir.reasoning.enabled ? 4096 : undefined);
    if (budget !== undefined) {
      const safeBudget = Math.max(1024, Math.round(budget));
      if (maxTokens <= safeBudget) maxTokens = safeBudget + Math.max(1024, ir.maxTokens ?? 0);
      thinking = { type: 'enabled', budget_tokens: safeBudget };
    }
  }
  const body: Obj = { model, max_tokens: maxTokens, messages, stream: ir.stream };
  if (ir.system) body.system = ir.system;
  if (thinking) body.thinking = thinking;
  // Extended thinking requires the default sampling settings.
  else if (ir.temperature !== undefined) body.temperature = ir.temperature;
  if (!thinking && ir.topP !== undefined) body.top_p = ir.topP;
  if (!thinking && ir.topK !== undefined) body.top_k = ir.topK;
  if (ir.stopSequences && ir.stopSequences.length > 0) body.stop_sequences = ir.stopSequences;
  if (ir.user) body.metadata = { user_id: ir.user };
  if (ir.tools.length > 0) {
    body.tools = ir.tools.map((tool: IRTool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      input_schema: tool.inputSchema,
    }));
  }
  if (ir.toolChoice !== undefined) {
    if (ir.toolChoice === 'auto') body.tool_choice = { type: 'auto' };
    else if (ir.toolChoice === 'none') body.tool_choice = { type: 'none' };
    else if (ir.toolChoice === 'required') body.tool_choice = { type: 'any' };
    else body.tool_choice = { type: 'tool', name: ir.toolChoice.name };
  }
  if (ir.parallelToolCalls === false) {
    body.tool_choice = { ...(isObj(body.tool_choice) ? body.tool_choice : { type: 'auto' }), disable_parallel_tool_use: true };
  }
  return body;
}

export function buildResponsesRequest(ir: IRRequest, model: string): Obj {
  const input: Obj[] = [];
  for (const msg of ir.messages) {
    if (msg.role === 'user') {
      const content: Obj[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') content.push({ type: 'input_text', text: part.text });
        else if (part.type === 'image') {
          const url = chatImageUrl(part);
          if (url) content.push({ type: 'input_image', image_url: url, ...(part.detail ? { detail: part.detail } : {}) });
        } else if (part.type === 'tool_result') {
          input.push({ type: 'function_call_output', call_id: part.toolUseId, output: part.content });
        }
      }
      if (content.length > 0) input.push({ type: 'message', role: 'user', content });
    } else {
      const content: Obj[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') content.push({ type: 'output_text', text: part.text });
        else if (part.type === 'thinking') {
          if (part.text) input.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: part.text }] });
        } else if (part.type === 'tool_use') {
          input.push({
            type: 'function_call',
            call_id: part.id,
            name: part.name,
            arguments: stringifyArguments(part.input),
          });
        } else if (part.type === 'image') {
          ir.warnings.push('Assistant image parts are not supported in translated Responses input and were omitted');
        }
      }
      if (content.length > 0) input.push({ type: 'message', role: 'assistant', content });
    }
  }
  const body: Obj = { model, input, stream: ir.stream, store: false };
  if (ir.system) body.instructions = ir.system;
  if (ir.maxTokens !== undefined) body.max_output_tokens = ir.maxTokens;
  if (ir.temperature !== undefined) body.temperature = ir.temperature;
  if (ir.topP !== undefined) body.top_p = ir.topP;
  if (ir.user) body.user = ir.user;
  if (ir.metadata) body.metadata = ir.metadata;
  if (ir.tools.length > 0) {
    body.tools = ir.tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.inputSchema,
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    }));
  }
  if (ir.toolChoice !== undefined) {
    if (typeof ir.toolChoice === 'string') body.tool_choice = ir.toolChoice;
    else body.tool_choice = { type: 'function', name: ir.toolChoice.name };
  }
  if (ir.parallelToolCalls !== undefined) body.parallel_tool_calls = ir.parallelToolCalls;
  if (ir.reasoning && ir.reasoning.enabled !== false) {
    const effort = ir.reasoning.effort ?? budgetToEffort(ir.reasoning.budgetTokens) ?? (ir.reasoning.enabled ? 'medium' : undefined);
    if (effort) body.reasoning = { effort, summary: 'auto' };
  }
  if (ir.outputFormat) {
    body.text = {
      format: ir.outputFormat.type === 'json_object'
        ? { type: 'json_object' }
        : {
            type: 'json_schema',
            name: ir.outputFormat.name ?? 'response',
            schema: ir.outputFormat.schema ?? { type: 'object' },
            ...(ir.outputFormat.strict !== undefined ? { strict: ir.outputFormat.strict } : {}),
          },
    };
  }
  if (ir.stopSequences && ir.stopSequences.length > 0) {
    ir.warnings.push('stop / stop_sequences are not supported by the OpenAI Responses API and were not forwarded');
  }
  return body;
}

export type { StopReason };
