import type { Usage } from '../types.js';

export type StopReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'stop_sequence' | 'error';

export interface IRTextPart { type: 'text'; text: string }
export interface IRImagePart {
  type: 'image';
  url?: string;
  mediaType?: string;
  data?: string;
  detail?: string;
}
export interface IRThinkingPart { type: 'thinking'; text: string; signature?: string }
export interface IRToolUsePart { type: 'tool_use'; id: string; name: string; input: unknown }
export interface IRToolResultPart {
  type: 'tool_result';
  toolUseId: string;
  content: string;
  isError?: boolean;
}
export type IRUserPart = IRTextPart | IRImagePart | IRToolResultPart;
export type IRAssistantPart = IRTextPart | IRImagePart | IRThinkingPart | IRToolUsePart;
export type IRContentPart = IRUserPart | IRThinkingPart | IRToolUsePart;

export interface IRMessage {
  role: 'user' | 'assistant';
  content: IRContentPart[];
}

export interface IRTool {
  name: string;
  description?: string;
  inputSchema: unknown;
  strict?: boolean;
}

export type IRToolChoice = 'auto' | 'none' | 'required' | { name: string };

export interface IRReasoning {
  enabled?: boolean;
  effort?: string;
  budgetTokens?: number;
}

export interface IROutputFormat {
  type: 'json_object' | 'json_schema';
  name?: string;
  schema?: unknown;
  strict?: boolean;
}

export interface IRRequest {
  model: string;
  system: string;
  messages: IRMessage[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  stream: boolean;
  tools: IRTool[];
  toolChoice?: IRToolChoice;
  parallelToolCalls?: boolean;
  reasoning?: IRReasoning;
  outputFormat?: IROutputFormat;
  seed?: number;
  user?: string;
  metadata?: Record<string, string>;
  /** Fields that could not be represented in the intermediate model. */
  warnings: string[];
}

export interface IRFinalResponse {
  id?: string;
  model?: string;
  content: Array<IRTextPart | IRThinkingPart | IRToolUsePart>;
  stopReason: StopReason;
  stopSequence?: string | null;
  usage: Usage;
}

export interface IRStreamEventBase { type: string }
export interface IRStartEvent extends IRStreamEventBase { type: 'start'; id?: string; model?: string }
export interface IRTextDeltaEvent extends IRStreamEventBase { type: 'text_delta'; text: string }
export interface IRReasoningDeltaEvent extends IRStreamEventBase { type: 'reasoning_delta'; text: string }
export interface IRSignatureDeltaEvent extends IRStreamEventBase { type: 'signature_delta'; signature: string }
export interface IRToolStartEvent extends IRStreamEventBase { type: 'tool_start'; slot: number; id?: string; name: string }
export interface IRToolDeltaEvent extends IRStreamEventBase { type: 'tool_delta'; slot: number; delta: string }
export interface IRToolEndEvent extends IRStreamEventBase { type: 'tool_end'; slot: number }
export interface IRUsageEvent extends IRStreamEventBase { type: 'usage'; usage: Usage }
export interface IRFinishEvent extends IRStreamEventBase { type: 'finish'; reason: StopReason }
export interface IRStreamErrorEvent extends IRStreamEventBase {
  type: 'error';
  message: string;
  errorType?: string;
  code?: string;
  status?: number;
}
export type IRStreamEvent =
  | IRStartEvent
  | IRTextDeltaEvent
  | IRReasoningDeltaEvent
  | IRSignatureDeltaEvent
  | IRToolStartEvent
  | IRToolDeltaEvent
  | IRToolEndEvent
  | IRUsageEvent
  | IRFinishEvent
  | IRStreamErrorEvent;

export interface StreamEncoder {
  readonly protocol: 'openai' | 'anthropic' | 'openai-responses';
  onEvent(event: IRStreamEvent): string[];
  /** Close the response (finish chunk / message_delta / response.completed). */
  end(): string[];
  /** Emit a protocol-native error after the stream was already committed. */
  emitError(message: string, errorType?: string, code?: string): string[];
  /** Whether a non-empty visible token (text, reasoning or tool argument) was emitted. */
  readonly emittedVisible: boolean;
}

export function newIRRequest(model: string, stream = false): IRRequest {
  return {
    model,
    system: '',
    messages: [],
    stream,
    tools: [],
    warnings: [],
  };
}

export function joinTextParts(parts: IRContentPart[], separator = '\n'): string {
  return parts.filter((p): p is IRTextPart => p.type === 'text').map((p) => p.text).join(separator);
}

export function safeJsonParse<T = unknown>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function stringifyArguments(input: unknown): string {
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input ?? {});
  } catch {
    return '{}';
  }
}

export function randomId(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
}

/** A client request cannot be represented in the target protocol without losing required semantics. */
export class TranslationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, code = 'unsupported_conversion', status = 400) {
    super(message);
    this.name = 'TranslationError';
    this.code = code;
    this.status = status;
  }
}
