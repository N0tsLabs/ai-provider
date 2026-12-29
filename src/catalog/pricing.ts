import type { CatalogModel, CostResult, ModelPricing, Usage } from '../types.js';

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function firstFinite(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const direct = finiteNumber(value);
  if (direct !== undefined) return direct;
  if (typeof value === 'object' && !Array.isArray(value)) {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      const n = finiteNumber(entry);
      if (n !== undefined) return n;
    }
  }
  return undefined;
}

/**
 * models.dev v1 uses a flat cost object; v2 nests text pricing under `cost.text`
 * and may carry cache write prices keyed by TTL. We estimate with the base text
 * rates only; multipliers, tiers and service-tier overrides are intentionally
 * not guessed.
 */
export function normalizeCost(cost: unknown): ModelPricing | null {
  if (!cost || typeof cost !== 'object') return null;
  const raw = cost as Record<string, unknown>;
  const text = raw.text && typeof raw.text === 'object' ? (raw.text as Record<string, unknown>) : null;
  const inputObj = text?.input && typeof text.input === 'object' ? (text.input as Record<string, unknown>) : null;
  const outputObj = text?.output && typeof text.output === 'object' ? (text.output as Record<string, unknown>) : null;
  const input = finiteNumber(inputObj ? inputObj.price : raw.input);
  const output = finiteNumber(outputObj ? outputObj.price : raw.output);
  if (input === undefined || output === undefined) return null;

  const cacheObj = inputObj?.cache && typeof inputObj.cache === 'object'
    ? (inputObj.cache as Record<string, unknown>)
    : null;
  const cacheRead = finiteNumber(cacheObj ? cacheObj.read : raw.cache_read) ?? firstFinite(raw.cache_read);
  const cacheWrite = firstFinite(cacheObj ? cacheObj.write : raw.cache_write) ?? firstFinite(raw.cache_write);

  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    currency: 'USD',
    unit: 'per_million_tokens',
  };
}

export function emptyUsage(): Usage {
  return {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    totalTokens: null,
    reportedCostUsd: null,
  };
}

export function hasUsage(usage: Usage | null | undefined): boolean {
  if (!usage) return false;
  return [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.totalTokens]
    .some((v) => v !== null);
}

/** Fill totals and clamp impossible negative values caused by inconsistent upstream reports. */
export function finalizeUsage(input: Partial<Usage>): Usage {
  const clean = (v: number | null | undefined): number | null => (
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null
  );
  const usage: Usage = {
    inputTokens: clean(input.inputTokens),
    outputTokens: clean(input.outputTokens),
    cacheReadTokens: clean(input.cacheReadTokens),
    cacheWriteTokens: clean(input.cacheWriteTokens),
    reasoningTokens: clean(input.reasoningTokens),
    totalTokens: clean(input.totalTokens),
    reportedCostUsd: typeof input.reportedCostUsd === 'number' && Number.isFinite(input.reportedCostUsd) && input.reportedCostUsd >= 0
      ? input.reportedCostUsd
      : null,
  };
  if (usage.totalTokens === null && (usage.inputTokens !== null || usage.outputTokens !== null)) {
    usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  return usage;
}

/**
 * Estimate cost using the models.dev base text rates. Missing usage or pricing
 * stays null instead of becoming a misleading zero.
 */
export function estimateCost(usage: Usage | null | undefined, pricing: ModelPricing | null | undefined): CostResult {
  const empty: CostResult = {
    costUsd: null,
    pricingStatus: 'no_usage',
    inputCostUsd: null,
    outputCostUsd: null,
    cacheReadCostUsd: null,
    cacheWriteCostUsd: null,
  };
  if (!hasUsage(usage)) return empty;
  if (!pricing) return { ...empty, pricingStatus: 'unpriced' };

  const totalInput = usage!.inputTokens ?? 0;
  const cacheRead = Math.min(usage!.cacheReadTokens ?? 0, totalInput);
  const cacheWrite = Math.min(usage!.cacheWriteTokens ?? 0, Math.max(0, totalInput - cacheRead));
  const uncached = Math.max(0, totalInput - cacheRead - cacheWrite);
  const output = usage!.outputTokens ?? 0;
  const million = 1_000_000;

  const inputCost = (uncached / million) * pricing.input;
  const outputCost = (output / million) * pricing.output;
  const cacheReadCost = cacheRead > 0 ? (cacheRead / million) * (pricing.cacheRead ?? pricing.input) : 0;
  const cacheWriteCost = cacheWrite > 0 ? (cacheWrite / million) * (pricing.cacheWrite ?? pricing.input) : 0;
  const total = inputCost + outputCost + cacheReadCost + cacheWriteCost;

  const allZeroRates = pricing.input === 0 && pricing.output === 0
    && (pricing.cacheRead ?? pricing.input) === 0 && (pricing.cacheWrite ?? pricing.input) === 0;
  return {
    costUsd: total,
    pricingStatus: allZeroRates && total === 0 ? 'free' : 'estimated',
    inputCostUsd: inputCost,
    outputCostUsd: outputCost,
    cacheReadCostUsd: cacheReadCost,
    cacheWriteCostUsd: cacheWriteCost,
  };
}

export function modelHasPrice(model: CatalogModel | undefined): boolean {
  return !!model?.pricing;
}
