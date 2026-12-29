import { useEffect, useMemo, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { chartPalette, useTheme, type ChartPalette } from '../theme';

echarts.use([BarChart, LineChart, PieChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer]);

export function useChartPalette(): ChartPalette {
  const { theme } = useTheme();
  return useMemo(() => chartPalette(theme), [theme]);
}

/** Reusable ECharts canvas with theme-aware re-init and responsive resizing. */
export function EChart({ option, height = 280, ariaLabel }: { option: any; height?: number; ariaLabel: string }) {
  const { theme } = useTheme();
  const nodeRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  useEffect(() => {
    const node = nodeRef.current;
    if (!node) return;
    const chart = echarts.init(node, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(node);
    return () => { observer.disconnect(); chart.dispose(); chartRef.current = null; };
  }, [theme]);
  useEffect(() => {
    const chart = chartRef.current;
    if (chart && option) chart.setOption(option, { notMerge: true, lazyUpdate: true });
  }, [option, theme]);
  return <div ref={nodeRef} className="echart-box" style={{ width: '100%', height }} role="img" aria-label={ariaLabel} />;
}

export function chartTooltip(palette: ChartPalette, extra: Record<string, unknown> = {}) {
  return {
    trigger: 'item',
    confine: true,
    backgroundColor: palette.tooltipBg,
    borderColor: palette.border,
    borderWidth: 1,
    padding: [8, 10],
    textStyle: { color: palette.text, fontSize: 11 },
    extraCssText: 'border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.24);',
    ...extra,
  };
}
