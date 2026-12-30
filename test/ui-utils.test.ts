import { describe, expect, it } from 'vitest';
import { fmtDuration, fmtNumberCompact, fmtTokens, groupModelsByFamily, modelFamily, modelTopPriority, requestCalendarLevel, sortModelsByProviderPriority, sortSourcesByPriority, updateVisibleSelection } from '../admin/src/utils.js';

describe('request calendar fixed thresholds', () => {
  it('keeps light usage light and opens each higher green tier at the exact lower bound', () => {
    expect(requestCalendarLevel(0)).toBe(0);
    expect(requestCalendarLevel(-3)).toBe(0);
    expect(requestCalendarLevel(1)).toBe(1);
    expect(requestCalendarLevel(37)).toBe(1);
    expect(requestCalendarLevel(99)).toBe(1);
    // Regression: 100 used to fall into level 1 because thresholds were compared as upper bounds.
    expect(requestCalendarLevel(100)).toBe(2);
    expect(requestCalendarLevel(299)).toBe(2);
    expect(requestCalendarLevel(300)).toBe(3);
    expect(requestCalendarLevel(499)).toBe(3);
    expect(requestCalendarLevel(500)).toBe(4);
    expect(requestCalendarLevel(999)).toBe(4);
    expect(requestCalendarLevel(1000)).toBe(5);
    expect(requestCalendarLevel(987654)).toBe(5);
  });
});

describe('Chinese dashboard number formatting', () => {
  it('uses 万 / 亿 / 万亿 for compact token counts and Chinese duration units', () => {
    expect(fmtTokens(9999)).toBe('9,999');
    expect(fmtTokens(10000)).toBe('1.0 万');
    expect(fmtTokens(268028)).toBe('26.8 万');
    expect(fmtTokens(100000000)).toBe('1.00 亿');
    expect(fmtTokens(1000000000000)).toBe('1.00 万亿');
    expect(fmtNumberCompact(12345)).toBe('1.2 万');
    expect(fmtNumberCompact(123456)).toBe('12 万');
    expect(fmtNumberCompact(250000000)).toBe('2.5 亿');
    expect(fmtDuration(950)).toBe('950 毫秒');
    expect(fmtDuration(1250)).toBe('1.25 秒');
    expect(fmtDuration(65000)).toBe('1 分 5 秒');
  });
});

describe('provider model selection across multiple searches', () => {
  it('applies select / deselect only to visible search results while preserving earlier batches', () => {
    const deepseek = ['deepseek-v3.2', 'deepseek-r1', 'deepseek-chat'];
    const qwen = ['qwen3-235b', 'qwen3-coder'];
    const everything = [...deepseek, ...qwen, 'gpt-5.4', 'claude-sonnet-4.5'];
    let selected: Set<string> = updateVisibleSelection(new Set(), everything, false);
    expect([...selected]).toEqual([]);

    // Search DeepSeek and click 全选当前: only these visible results are selected.
    selected = updateVisibleSelection(selected, deepseek, true);
    expect([...selected]).toEqual(deepseek);

    // Search Qwen and click 全选当前: add the new batch, keep DeepSeek selected.
    selected = updateVisibleSelection(selected, qwen, true);
    expect(selected.size).toBe(5);
    expect(deepseek.every((id) => selected.has(id))).toBe(true);
    expect(qwen.every((id) => selected.has(id))).toBe(true);
    expect(selected.has('gpt-5.4')).toBe(false);

    // Search DeepSeek again and click 取消当前: remove only that batch, keep Qwen.
    selected = updateVisibleSelection(selected, deepseek, false);
    expect([...selected]).toEqual(qwen);

    // With no search filter, 取消全选 clears everything.
    selected = updateVisibleSelection(selected, everything, false);
    expect(selected.size).toBe(0);
    // Pure: the original Set passed to helpers was never mutated.
    const original = new Set(['gpt-5.4']);
    const updated = updateVisibleSelection(original, deepseek, true);
    expect([...original]).toEqual(['gpt-5.4']);
    expect([...updated]).toEqual(['gpt-5.4', ...deepseek]);
  });
});

describe('automatic model family detection', () => {
  it('groups common model families from varying names, versions, casing and vendor prefixes, plus unknown families by first word', () => {
    const models = [
      { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6' },
      { id: 'anthropic/claude-fable-5-2', name: 'Claude Fable 5.2' },
      { id: 'sonnet-4', name: 'Sonnet 4' },
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek-r1', name: 'DeepSeek R1' },
      { id: 'deepseek/deepseek-v3.2', name: 'DeepSeek V3.2' },
      { id: 'gpt-5.4', name: 'GPT-5.4' },
      { id: 'gpt-4o-mini', name: 'GPT-4o mini' },
      { id: 'chatgpt-4o-latest', name: 'ChatGPT 4o Latest' },
      { id: 'qwen3-235b', name: 'Qwen3 235B' },
      { id: 'qwen-max', name: 'Qwen Max' },
      { id: 'qwen2.5-coder-32b', name: 'Qwen2.5 Coder' },
      { id: 'models/gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      { id: 'meta-llama/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B' },
      { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B' },
      { id: 'o3-mini', name: 'o3 mini' },
      { id: 'openai/o4-mini', name: 'o4 mini' },
      { id: 'acme-chat-1', name: 'Acme Chat 1' },
      { id: 'acme-pro', name: 'Acme Pro' },
    ];
    const groups = groupModelsByFamily(models, (m) => m.id, (m) => m.name);
    const byLabel = Object.fromEntries(groups.map((g) => [g.label, g.models.map((m) => m.id)]));
    expect(byLabel.Claude).toEqual(['claude-sonnet-5-6', 'anthropic/claude-fable-5-2', 'sonnet-4']);
    expect(byLabel.DeepSeek).toEqual(['deepseek-chat', 'deepseek-r1', 'deepseek/deepseek-v3.2']);
    expect(byLabel.GPT).toEqual(['gpt-5.4', 'gpt-4o-mini', 'chatgpt-4o-latest']);
    expect(byLabel.Qwen).toEqual(['qwen3-235b', 'qwen-max', 'qwen2.5-coder-32b']);
    expect(byLabel.Gemini).toEqual(['models/gemini-2.5-pro', 'gemini-2.5-flash']);
    expect(byLabel.Llama).toEqual(['meta-llama/Llama-3.3-70B-Instruct', 'llama-3.1-8b-instant']);
    expect(byLabel['OpenAI o 系列']).toEqual(['o3-mini', 'openai/o4-mini']);
    expect(byLabel.Acme).toEqual(['acme-chat-1', 'acme-pro']);
    expect(groups.reduce((sum, g) => sum + g.models.length, 0)).toBe(models.length);
    expect(modelFamily('deepseek/deepseek-chat')).toEqual({ key: 'deepseek', label: 'DeepSeek' });
    expect(modelFamily('unknown-model-2')).toEqual({ key: 'unknown', label: 'Unknown' });
  });
});

describe('model list priority ordering', () => {
  const source = (providerId: string, priority: number) => ({ providerId, priority });
  const models = [
    { id: 'claude-haiku-4-5', sources: [source('low', 40)] },
    { id: 'claude-sonnet-4-6', sources: [source('low', 40), source('mid', 80)] },
    { id: 'claude-opus-4-6', sources: [source('high', 120)] },
    { id: 'claude-sonnet-4-5', sources: [source('very-low', 10)] },
    { id: 'claude-fable-5-2', sources: [source('mid-a', 80)] },
    { id: 'orphan-model' },
  ];
  it('sorts sources by priority descending without mutating the input and returns the highest priority per model', () => {
    const raw = [source('low', 10), source('high', 120), source('mid', 50)];
    expect(sortSourcesByPriority(raw).map((s) => s.providerId)).toEqual(['high', 'mid', 'low']);
    expect(raw.map((s) => s.providerId)).toEqual(['low', 'high', 'mid']);
    expect(modelTopPriority({ sources: raw })).toBe(120);
    expect(modelTopPriority({ sources: [] })).toBeNull();
    expect(modelTopPriority({})).toBeNull();
  });

  it('orders models inside each family by the highest provider priority, then id, with unknown priority last', () => {
    const sorted = sortModelsByProviderPriority(models);
    expect(sorted.map((m) => m.id)).toEqual([
      'claude-opus-4-6', 'claude-fable-5-2', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-sonnet-4-5', 'orphan-model',
    ]);
    const grouped = groupModelsByFamily(sorted, (m) => m.id);
    expect(grouped.map((g) => g.label)).toEqual(['Claude', 'Orphan']);
    expect(grouped[0]!.models.map((m) => m.id)).toEqual(['claude-opus-4-6', 'claude-fable-5-2', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-sonnet-4-5']);
    expect(sorted).toHaveLength(models.length);
    // The helper returns a new array and leaves the original API order intact.
    expect(models[0]!.id).toBe('claude-haiku-4-5');
  });
});
