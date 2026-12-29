import type { Usage } from '../types.js';
import { emptyUsage, finalizeUsage, hasUsage } from '../catalog/pricing.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function n(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function reportedCost(...objects: unknown[]): number | null {
  for (const obj of objects) {
    if (!isRecord(obj)) continue;
    const direct = n(obj.cost);
    if (direct !== null) return direct;
    if (isRecord(obj.opencode)) {
      const opencodeCost = n(obj.opencode.cost);
      if (opencodeCost !== null) return opencodeCost;
    }
  }
  return null;
}

/** OpenAI Chat Completions usage (prompt_tokens already includes cached tokens). */
export function normalizeOpenAIChatUsage(raw: unknown): Usage {
  if (!isRecord(raw)) return emptyUsage();
  const input = n(raw.prompt_tokens) ?? n(raw.input_tokens);
  const output = n(raw.completion_tokens) ?? n(raw.output_tokens);
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {};
  const completionDetails = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : {};
  const cacheRead = n(promptDetails.cached_tokens) ?? n(raw.cached_tokens);
  const cacheWrite = n(promptDetails.cache_creation_tokens) ?? n(promptDetails.cache_write_tokens);
  const reasoning = n(completionDetails.reasoning_tokens) ?? n(raw.reasoning_tokens);
  return finalizeUsage({
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
    totalTokens: n(raw.total_tokens),
    reportedCostUsd: reportedCost(raw),
  });
}

/** OpenAI Responses usage. Cached and reasoning tokens are subsets of the totals. */
export function normalizeResponsesUsage(raw: unknown): Usage {
  if (!isRecord(raw)) return emptyUsage();
  const inputDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
  const outputDetails = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : {};
  return finalizeUsage({
    inputTokens: n(raw.input_tokens),
    outputTokens: n(raw.output_tokens),
    cacheReadTokens: n(inputDetails.cached_tokens),
    cacheWriteTokens: n(inputDetails.cache_creation_tokens) ?? n(inputDetails.cache_write_tokens),
    reasoningTokens: n(outputDetails.reasoning_tokens),
    totalTokens: n(raw.total_tokens),
    reportedCostUsd: reportedCost(raw),
  });
}

/**
 * Anthropic Messages usage. `input_tokens` excludes cache reads/writes, so the
 * gateway's total input adds all three buckets.
 */
export function normalizeAnthropicUsage(raw: unknown): Usage {
  if (!isRecord(raw)) return emptyUsage();
  const uncached = n(raw.input_tokens);
  const cacheRead = n(raw.cache_read_input_tokens);
  let cacheWrite = n(raw.cache_creation_input_tokens);
  if (cacheWrite === null && isRecord(raw.cache_creation)) {
    const parts = Object.values(raw.cache_creation).map(n).filter((v): v is number => v !== null);
    if (parts.length > 0) cacheWrite = parts.reduce((a, b) => a + b, 0);
  }
  const output = n(raw.output_tokens);
  const inputTotal = uncached === null && cacheRead === null && cacheWrite === null
    ? null
    : (uncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return finalizeUsage({
    inputTokens: inputTotal,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: null,
    totalTokens: inputTotal !== null || output !== null ? (inputTotal ?? 0) + (output ?? 0) : null,
    reportedCostUsd: reportedCost(raw),
  });
}

/** Merge partial usage snapshots (streaming windows): keep the largest reported value. */
export function mergeUsage(a: Usage | null | undefined, b: Usage | null | undefined): Usage {
  if (!a || !hasUsage(a)) return b ? { ...b } : emptyUsage();
  if (!b || !hasUsage(b)) return { ...a };
  const max = (x: number | null, y: number | null): number | null => {
    if (x === null) return y;
    if (y === null) return x;
    return Math.max(x, y);
  };
  return finalizeUsage({
    inputTokens: max(a.inputTokens, b.inputTokens),
    outputTokens: max(a.outputTokens, b.outputTokens),
    cacheReadTokens: max(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: max(a.cacheWriteTokens, b.cacheWriteTokens),
    reasoningTokens: max(a.reasoningTokens, b.reasoningTokens),
    // Input and output can arrive in separate stream events (Anthropic usage).
    totalTokens: null,
    reportedCostUsd: b.reportedCostUsd ?? a.reportedCostUsd,
  });
}

export function openAIUsagePayload(usage: Usage): Record<string, unknown> {
  const prompt = usage.inputTokens ?? 0;
  const completion = usage.outputTokens ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: usage.totalTokens ?? prompt + completion,
    ...(usage.cacheReadTokens !== null
      ? { prompt_tokens_details: { cached_tokens: usage.cacheReadTokens } }
      : {}),
    ...(usage.reasoningTokens !== null
      ? { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
      : {}),
  };
}

export function responsesUsagePayload(usage: Usage): Record<string, unknown> {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: usage.cacheReadTokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
    total_tokens: usage.totalTokens ?? input + output,
  };
}

export function anthropicUsagePayload(usage: Usage): Record<string, unknown> {
  const totalInput = usage.inputTokens ?? 0;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const uncached = Math.max(0, totalInput - cacheRead - cacheWrite);
  return {
    input_tokens: uncached,
    output_tokens: usage.outputTokens ?? 0,
    ...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cache_creation_input_tokens: cacheWrite } : {}),
  };
}

export function usageIsZero(usage: Usage): boolean {
  return (usage.inputTokens ?? 0) === 0 && (usage.outputTokens ?? 0) === 0;
}
