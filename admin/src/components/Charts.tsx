import { useMemo, type ReactElement } from 'react';
import { EChart, chartTooltip, useChartPalette } from './EChart';
import { fmtCost, fmtDuration, fmtInt, fmtNumberCompact, fmtTokens, localDateKey, REQUEST_CALENDAR_THRESHOLDS, relativeTime, requestCalendarLevel } from '../utils';
import type { ChartPalette } from '../theme';

export type CalendarMetric = 'requests' | 'tokens' | 'cost';
export function calendarMetricValue(day: any, metric: CalendarMetric): number {
  if (metric === 'requests') return day.requests;
  if (metric === 'cost') return day.costUsd;
  return day.totalTokens;
}
// 请求数使用 utils 中的固定高阈值：1–99、100–299、300–499、500–999、1000+。
// 聊天/Agent 每天几百上千次很常见，不能再用相对分位数把几十次染成深绿。
const CALENDAR_LEVELS = 5;
function thresholdsFor(days: any[], metric: CalendarMetric): number[] {
  if (metric === 'requests') return [...REQUEST_CALENDAR_THRESHOLDS];
  const positive = days.map((d) => calendarMetricValue(d, metric)).filter((v) => v > 0).sort((a, b) => a - b);
  if (positive.length === 0) return [Infinity, Infinity, Infinity, Infinity];
  return [0.2, 0.4, 0.6, 0.8].map((q) => positive[Math.min(positive.length - 1, Math.floor(q * (positive.length - 1)))]);
}

export function CalendarHeatmap({ calendar, metric }: { calendar: any; metric: CalendarMetric }) {
  const days: any[] = calendar?.days || [];
  if (days.length === 0) return <div className="empty-state"><div className="empty-icon">◇</div><strong>暂无日历数据</strong></div>;
  const thresholds = thresholdsFor(days, metric);
  const levelOf = (v: number) => {
    if (!(v > 0)) return 0;
    if (metric === 'requests') {
      // Fixed lower bounds: 1–99, 100–299, 300–499, 500–999, 1000+.
      return requestCalendarLevel(v);
    }
    // Positive-value quantiles for tokens/cost: thresholds are inclusive upper bounds.
    for (let i = 0; i < thresholds.length; i++) if (v <= thresholds[i]!) return i + 1;
    return CALENDAR_LEVELS;
  };
  const firstDate = new Date(`${days[0].bucket}T00:00:00Z`);
  const pad = Number.isNaN(firstDate.getTime()) ? 0 : firstDate.getUTCDay();
  const cells: any[] = [...Array(pad).fill(null), ...days];
  const weeks = Math.ceil(cells.length / 7);
  const todayKey = localDateKey();
  const cellSize = 14, gap = 4;
  const cols: ReactElement[][] = [];
  for (let w = 0; w < weeks; w++) {
    const week = cells.slice(w * 7, w * 7 + 7);
    const col: ReactElement[] = [];
    for (let d = 0; d < 7; d++) {
      const day = week[d];
      if (!day) { col.push(<span key={`${w}-${d}`} className="cal-cell empty" aria-hidden="true" />); continue; }
      const level = levelOf(calendarMetricValue(day, metric));
      const tip = `<div class="cal-tip"><strong>${day.bucket} · ${relativeTime(Date.parse(`${day.bucket}T12:00:00`))}</strong><span>${fmtInt(day.requests)} 次请求 · 成功率 ${day.requests ? Math.round((day.successRequests / day.requests) * 100) : 0}%</span><span>${fmtInt(day.totalTokens)} 个令牌 · ${fmtCost(day.costUsd)}</span></div>`;
      col.push(<span key={day.bucket} className={`cal-cell${day.bucket === todayKey ? ' today' : ''}`} data-level={level} data-tip={tip} aria-label={`${day.bucket} ${fmtInt(day.requests)} 次请求`} />);
    }
    cols.push(col);
  }
  const monthLabels: Array<{ col: number; label: string }> = [];
  let lastMonth = '';
  for (let w = 0; w < weeks; w++) {
    const firstReal = cells.slice(w * 7, w * 7 + 7).find(Boolean);
    if (!firstReal) continue;
    const month = firstReal.bucket.slice(5, 7);
    if (month !== lastMonth) {
      monthLabels.push({ col: w, label: month === '01' || lastMonth === '' ? `${firstReal.bucket.slice(2, 4)}年${Number(month)}月` : `${Number(month)}月` });
      lastMonth = month;
    }
  }
  const totals = days.reduce((acc, d) => ({ requests: acc.requests + d.requests, tokens: acc.tokens + d.totalTokens, cost: acc.cost + d.costUsd }), { requests: 0, tokens: 0, cost: 0 });
  const activeDays = days.filter((d) => d.requests > 0).length;
  return (
    <>
      <div className="heatmap-wrap">
        <div className="cal-weekdays" aria-hidden="true">{['', '周一', '', '周三', '', '周五', ''].map((x, i) => <span key={i}>{x}</span>)}</div>
        <div className="cal-main">
          <div className="cal-months" style={{ width: weeks * (cellSize + gap) - gap }}>
            {monthLabels.map((m) => <span key={`${m.col}-${m.label}`} className="cal-month-label" style={{ left: m.col * (cellSize + gap) }}>{m.label}</span>)}
          </div>
          <div className="cal-weeks" role="img" aria-label="过去一年每日使用强度日历">
            {cols.map((col, i) => <div key={i} style={{ display: 'contents' }}>{col}</div>)}
          </div>
        </div>
      </div>
      <div className="cal-footer">
        <div className="cal-summary">过去一年 <strong>{fmtInt(totals.requests)}</strong> 次请求 · <strong>{fmtInt(totals.tokens)}</strong> 个令牌 · 估算 <strong>{fmtCost(totals.cost)}</strong> · 活跃 <strong>{activeDays}</strong> 天</div>
        <div className="cal-legend-wrap">
          {metric === 'requests' && <span className="cal-threshold-note">每日请求：1–99 / 100–299 / 300–499 / 500–999 / 1000+</span>}
          <div className="cal-legend"><span>少</span>{Array.from({ length: CALENDAR_LEVELS + 1 }, (_, l) => <span key={l} className="cal-cell" data-level={l} />)}<span>多</span></div>
        </div>
      </div>
    </>
  );
}

export type TrendMetric = 'requests' | 'tokens' | 'cost';
function axisMetricLabel(metric: TrendMetric): string {
  return metric === 'requests' ? '请求次数' : metric === 'tokens' ? '令牌用量' : '估算成本';
}
export function bucketLabel(bucket: string): string {
  if (bucket.includes('T')) return `${bucket.slice(11, 16)}时`;
  const parts = bucket.split('-');
  return `${Number(parts[1])}/${Number(parts[2])}`;
}
export function TrendChart({ buckets, metric, height = 280 }: { buckets: any[]; metric: TrendMetric; height?: number }) {
  const colors = useChartPalette();
  const option = useMemo(() => {
    const meta = metric === 'requests'
      ? { label: '请求次数', color: colors.cyan, axis: (v: number) => fmtNumberCompact(v) }
      : metric === 'tokens'
        ? { label: '令牌用量', color: colors.green, axis: (v: number) => fmtNumberCompact(v) }
        : { label: '估算成本', color: colors.yellow, axis: (v: number) => fmtCost(v, 2) };
    const valueOf = (b: any) => metric === 'requests' ? b.requests : metric === 'cost' ? b.costUsd : b.totalTokens;
    const list = buckets || [];
    return {
      animationDuration: 420,
      grid: { left: 64, right: 22, top: 24, bottom: list.length > 20 ? 48 : 34 },
      tooltip: chartTooltip(colors, {
        trigger: 'axis', confine: true,
        axisPointer: { type: 'line', lineStyle: { color: meta.color, width: 1, type: 'dashed' } },
        formatter: (params: any) => {
          const b = list[Array.isArray(params) ? params[0]?.dataIndex ?? 0 : params?.dataIndex ?? 0];
          if (!b) return '';
          const title = String(b.bucket).includes('T') ? `${String(b.bucket).replace('T', ' ')}` : b.bucket;
          return `<div style="min-width:190px"><div style="font-weight:650;margin-bottom:5px;color:${colors.text}">${title}</div><div>请求：<b>${fmtInt(b.requests)}</b> 次（成功 ${fmtInt(b.successRequests)}，失败 ${fmtInt(b.failedRequests)}）</div><div>令牌：<b>${fmtInt(b.totalTokens)}</b>（输入 ${fmtInt(b.inputTokens)} / 输出 ${fmtInt(b.outputTokens)}）</div><div>估算成本：<b>${fmtCost(b.costUsd)}</b></div><div>平均延迟：<b>${fmtDuration(b.avgLatencyMs)}</b>${b.avgTtftMs !== null ? ` · 首字 ${fmtDuration(b.avgTtftMs)}` : ''}</div></div>`;
        },
      }),
      xAxis: {
        type: 'category', boundaryGap: false, data: list.map((b) => bucketLabel(String(b.bucket))),
        axisLine: { lineStyle: { color: colors.grid } }, axisTick: { show: false },
        axisLabel: { color: colors.muted, fontSize: 10, fontFamily: 'Consolas, monospace', rotate: list.length > 18 ? 32 : 0, interval: list.length > 34 ? 'auto' : 0, margin: 10 },
      },
      yAxis: {
        type: 'value', min: 0, splitNumber: 4,
        axisLabel: { color: colors.muted, fontSize: 10, fontFamily: 'Consolas, monospace', formatter: (v: number) => meta.axis(v) },
        splitLine: { lineStyle: { color: colors.grid, type: 'dashed', opacity: 0.7 } },
      },
      series: [{
        name: meta.label, type: 'line', smooth: 0.25, showSymbol: false, symbol: 'circle', symbolSize: 6,
        data: list.map(valueOf), lineStyle: { width: 2.4, color: meta.color },
        itemStyle: { color: meta.color, borderColor: colors.bg, borderWidth: 2 },
        areaStyle: { color: meta.color, opacity: colors === undefined ? 0.1 : 0.13 },
        emphasis: { focus: 'series', scale: 1.2 },
      }],
    };
  }, [buckets, metric, colors]);
  return <EChart option={option} height={height} ariaLabel={`${axisMetricLabel(metric)}时间趋势图`} />;
}

export interface DonutItem { name: string; value: number; color?: string }
export function CategoricalDonut({ items, centerValue, centerLabel, height = 260, unit = '', palette }: { items: DonutItem[]; centerValue?: string; centerLabel?: string; height?: number; unit?: string; palette?: ChartPalette }) {
  const hookColors = useChartPalette();
  const colors = palette || hookColors;
  const option = useMemo(() => {
    const data = items.filter((i) => i.value > 0).map((i, idx) => ({ name: i.name, value: i.value, itemStyle: { color: i.color || colors.series[idx % colors.series.length] } }));
    return {
      color: colors.series,
      tooltip: chartTooltip(colors, { trigger: 'item', formatter: (p: any) => `<b>${p.name}</b><br/>${p.marker} ${Number(p.value).toLocaleString('zh-CN')}${unit} · ${p.percent}%` }),
      legend: { bottom: 0, type: 'scroll', icon: 'circle', itemWidth: 8, itemHeight: 8, itemGap: 12, textStyle: { color: colors.muted, fontSize: 10.5 }, pageTextStyle: { color: colors.muted }, pageIconColor: colors.muted, pageIconInactiveColor: colors.faint },
      series: [{
        type: 'pie', radius: ['54%', '74%'], center: ['50%', '45%'], avoidLabelOverlap: true, minAngle: 2,
        itemStyle: { borderColor: colors.bg, borderWidth: 2, borderRadius: 3 },
        label: { show: false }, labelLine: { show: false },
        emphasis: { scale: true, scaleSize: 5 }, data,
      }],
    };
  }, [items, colors, unit]);
  if (items.every((i) => !(i.value > 0))) return <div className="chart-empty" style={{ height }}>暂无数据</div>;
  return (
    <div className="echart-donut" style={{ height }}>
      <EChart option={option} height={height} ariaLabel={`${centerLabel || '占比'}环形图`} />
      {centerValue && <div className="echart-donut-center"><strong>{centerValue}</strong><span>{centerLabel}</span></div>}
    </div>
  );
}

export interface RankItem { name: string; value: number; secondary?: string; displayValue?: string }
export function HorizontalRankChart({ items, height, colorKey = 'cyan', unit = '', ariaLabel }: { items: RankItem[]; height?: number; colorKey?: keyof ChartPalette; unit?: string; ariaLabel: string }) {
  const colors = useChartPalette();
  const option = useMemo(() => {
    const list = [...items].reverse();
    const color = colors[colorKey] as string;
    return {
      animationDuration: 420,
      grid: { left: 12, right: 62, top: 8, bottom: 8, containLabel: true },
      tooltip: chartTooltip(colors, { trigger: 'axis', axisPointer: { type: 'shadow', shadowStyle: { color: colors.grid, opacity: 0.25 } }, formatter: (params: any) => { const p = Array.isArray(params) ? params[0] : params; const item = list[p.dataIndex]; return item ? `<b>${item.name}</b><br/>${fmtInt(item.value)} ${unit}${item.secondary ? `<br/>${item.secondary}` : ''}` : ''; } }),
      xAxis: { type: 'value', show: false },
      yAxis: {
        type: 'category', data: list.map((i) => i.name), triggerEvent: true,
        axisLine: { show: false }, axisTick: { show: false },
        axisLabel: { color: colors.text, fontSize: 10.5, fontFamily: 'Consolas, monospace', width: 160, overflow: 'truncate' },
      },
      series: [{
        type: 'bar', barMaxWidth: 15, data: list.map((i) => i.value), showBackground: true,
        backgroundStyle: { color: colors.grid, opacity: 0.38, borderRadius: [0, 4, 4, 0] },
        itemStyle: { color, borderRadius: [0, 4, 4, 0] },
        label: { show: true, position: 'right', color: colors.muted, fontSize: 10, fontFamily: 'Consolas, monospace', formatter: (p: any) => fmtNumberCompact(Number(p.value)) },
      }],
    };
  }, [items, colors, colorKey, unit]);
  if (!items.length) return <div className="chart-empty" style={{ height: height || 240 }}>所选范围内暂无数据</div>;
  return <EChart option={option} height={height || Math.max(190, items.length * 29 + 28)} ariaLabel={ariaLabel} />;
}

export function VerticalBarChart({ items, height = 240, colorKey = 'cyan', unit = '', ariaLabel }: { items: RankItem[]; height?: number; colorKey?: keyof ChartPalette; unit?: string; ariaLabel: string }) {
  const colors = useChartPalette();
  const option = useMemo(() => {
    const color = colors[colorKey] as string;
    return {
      animationDuration: 380,
      grid: { left: 42, right: 12, top: 20, bottom: 28 },
      tooltip: chartTooltip(colors, { trigger: 'axis', axisPointer: { type: 'shadow', shadowStyle: { color: colors.grid, opacity: .25 } }, formatter: (params: any) => { const p = Array.isArray(params) ? params[0] : params; const item = items[p.dataIndex]; return item ? `<b>${item.name}</b><br/>${fmtInt(item.value)} ${unit}${item.secondary ? `<br/>${item.secondary}` : ''}` : ''; } }),
      xAxis: { type: 'category', data: items.map((i) => i.name), axisLine: { lineStyle: { color: colors.grid } }, axisTick: { show: false }, axisLabel: { color: colors.muted, fontSize: 10, interval: 0 } },
      yAxis: { type: 'value', minInterval: 1, splitNumber: 3, axisLabel: { color: colors.muted, fontSize: 10, fontFamily: 'Consolas, monospace' }, splitLine: { lineStyle: { color: colors.grid, type: 'dashed', opacity: .65 } } },
      series: [{ type: 'bar', data: items.map((i) => i.value), barMaxWidth: 26, itemStyle: { color, borderRadius: [4, 4, 0, 0] }, emphasis: { itemStyle: { opacity: .82 } } }],
    };
  }, [items, colors, colorKey, unit]);
  if (!items.length) return <div className="chart-empty" style={{ height }}>暂无数据</div>;
  return <EChart option={option} height={height} ariaLabel={ariaLabel} />;
}
