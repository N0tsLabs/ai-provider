import { describe, expect, it } from 'vitest';
import { fmtDuration, fmtNumberCompact, fmtTokens, requestCalendarLevel, updateVisibleSelection } from '../admin/src/utils.js';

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
