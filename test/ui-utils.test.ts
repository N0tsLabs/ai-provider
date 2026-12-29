import { describe, expect, it } from 'vitest';
import { fmtDuration, fmtNumberCompact, fmtTokens, requestCalendarLevel } from '../admin/src/utils.js';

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
