import { useEffect, useState } from 'react';
import { api } from '../api';
import { CategoricalDonut, HorizontalRankChart, TrendChart, VerticalBarChart, type TrendMetric } from '../components/Charts';
import { useChartPalette } from '../components/EChart';
import { SelectField } from '../components/SelectField';
import { fmtCost, fmtDateTime, fmtDuration, fmtInt, fmtTokens, tzOffsetMinutes } from '../utils';
import { Icon } from '../icons';

const RANGES: Record<string, { ms: number; bucket: string; label: string }> = {
  '24h': { ms: 24 * 3600000, bucket: 'hour', label: '近 24 小时' },
  '7d': { ms: 7 * 86400000, bucket: 'hour', label: '近 7 天' },
  '30d': { ms: 30 * 86400000, bucket: 'day', label: '近 30 天' },
  '90d': { ms: 90 * 86400000, bucket: 'day', label: '近 90 天' },
};
const PROTOCOL_NAMES: Record<string, string> = {
  'openai-chat': 'OpenAI 对话',
  anthropic: 'Anthropic 消息',
  'openai-responses': 'OpenAI 响应',
};
const LATENCY_NAMES: Record<string, string> = {
  lt500: '不足 0.5 秒',
  ms500_1000: '0.5–1 秒',
  ms1000_3000: '1–3 秒',
  ms3000_10000: '3–10 秒',
  gte10000: '10 秒及以上',
};
function Bars({ value, color, width = 76 }: { value: number; color: string; width?: number }) {
  return <span className="tiny-bar" style={{ width }}><i style={{ width: `${Math.max(0, Math.min(100, value))}%`, background: color }} /></span>;
}

export function AnalyticsPage({ tick }: { tick: number }) {
  const colors = useChartPalette();
  const [range, setRange] = useState('30d');
  const [bucket, setBucket] = useState('day');
  const [metric, setMetric] = useState<TrendMetric>('tokens');
  const [provider, setProvider] = useState('');
  const [providers, setProviders] = useState<any[]>([]);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => { api('/admin/api/providers').then((d) => setProviders(d.providers)).catch(() => setProviders([])); }, [tick]);
  useEffect(() => {
    const controller = new AbortController();
    const to = Date.now(), from = to - RANGES[range]!.ms;
    const params = new URLSearchParams({ from: String(from), to: String(to), bucket, tz_offset: String(tzOffsetMinutes()) });
    if (provider) params.set('provider', provider);
    setLoading(true); setError('');
    api(`/admin/api/stats?${params}`, { signal: controller.signal }).then((d) => { setData(d); setLoading(false); }).catch((e) => { if (e.name !== 'AbortError' && e.status !== 401) { setError(e.message); setLoading(false); } });
    return () => controller.abort();
  }, [range, bucket, provider, tick]);
  const providerOptions = [{ value: '', label: '全部服务商' }, ...providers.map((p) => ({ value: p.id, label: p.name || p.id }))];
  const summary = data?.summary;
  const success = summary ? (summary.requests > 0 ? (summary.successRequests / summary.requests) * 100 : 0) : 0;
  const totalTokens = summary?.totalTokens || 1;

  const input = summary?.inputTokens || 0;
  const output = summary?.outputTokens || 0;
  const cacheRead = summary?.cacheReadTokens || 0;
  const cacheWrite = summary?.cacheWriteTokens || 0;
  const uncached = Math.max(0, input - cacheRead - cacheWrite);
  const tokenItems = summary ? [
    { name: '未缓存输入', value: uncached, color: colors.cyan },
    { name: '缓存读取', value: cacheRead, color: colors.green },
    ...(cacheWrite > 0 ? [{ name: '缓存写入', value: cacheWrite, color: colors.yellow }] : []),
    { name: '输出', value: output, color: colors.purple },
  ] : [];
  const protocolItems = (data?.byProtocol || []).map((item: any, index: number) => ({
    name: PROTOCOL_NAMES[item.protocol] || item.protocol || '其他协议',
    value: item.requests || 0,
    color: colors.series[index % colors.series.length],
  }));
  const latencyItems = (data?.byLatency || []).map((item: any) => ({
    name: LATENCY_NAMES[item.id] || item.id,
    value: item.requests || 0,
  }));
  const costItems = summary ? [
    { name: '未缓存输入', value: summary.inputCostUsd || 0, color: colors.cyan },
    { name: '输出', value: summary.outputCostUsd || 0, color: colors.purple },
    { name: '缓存读取', value: summary.cacheReadCostUsd || 0, color: colors.green },
    { name: '缓存写入', value: summary.cacheWriteCostUsd || 0, color: colors.yellow },
  ] : [];
  const modelItems = [...(data?.byModel || [])]
    .sort((a: any, b: any) => b.requests - a.requests || b.totalTokens - a.totalTokens)
    .slice(0, 10)
    .map((item: any) => ({
      name: item.model,
      value: item.requests,
      secondary: `${fmtTokens(item.totalTokens)} 个令牌 · 估算 ${fmtCost(item.costUsd)} · 平均 ${fmtDuration(item.avgLatencyMs)}`,
    }));
  const clientItems = [...(data?.byClient || [])]
    .sort((a: any, b: any) => b.requests - a.requests)
    .slice(0, 8)
    .map((item: any) => ({
      name: item.client,
      value: item.requests,
      secondary: `成功 ${fmtInt(item.successes)} 次 · 失败 ${fmtInt(item.failed)} 次 · ${fmtTokens(item.totalTokens)} 个令牌 · 估算 ${fmtCost(item.costUsd)}`,
    }));

  return (
    <div className="analytics-page">
      <div className="page-head"><div><div className="lead">按小时或自然日聚合每一次请求的令牌、估算成本与延迟。金额按 models.dev 基础文本定价估算，不包含服务商附加费或折扣。</div></div></div>
      <div className="card" style={{ padding: '16px 18px' }}><div className="filters">
        <div className="filter-field"><label>时间范围</label><div className="segmented">{Object.entries(RANGES).map(([k, r]) => <button key={k} className={range === k ? 'active' : ''} onClick={() => { setRange(k); setBucket(r.bucket); }}>{r.label}</button>)}</div></div>
        <div className="filter-field"><label>聚合粒度</label><div className="segmented">{['hour', 'day'].map((b) => <button key={b} className={bucket === b ? 'active' : ''} onClick={() => setBucket(b)}>{b === 'hour' ? '按小时' : '按天'}</button>)}</div></div>
        <div className="filter-field"><label>服务商</label><SelectField value={provider} onChange={setProvider} options={providerOptions} style={{ minWidth: 165 }} /></div>
        <div className="filter-field"><label>时区</label><span className="badge">世界协调时 UTC{tzOffsetMinutes() >= 0 ? '+' : ''}{tzOffsetMinutes() / 60}</span></div>
      </div></div>
      <div className="section-gap">
        {loading || !data ? <><div className="kpi-grid">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton kpi" />)}</div><div className="analytics-grid"><div className="skeleton" style={{ height: 360, borderRadius: 18 }} /><div className="skeleton" style={{ height: 360, borderRadius: 18 }} /></div></>
          : error ? <div className="card load-error"><strong>统计数据加载失败</strong><span>{error}</span></div> : <>
            <div className="kpi-grid">
              <div className="kpi"><div className="kpi-top"><span className="kpi-label">请求总数</span><span className="kpi-icon"><Icon name="requests" /></span></div><div className="kpi-value">{fmtInt(summary.requests)}</div><div className="kpi-foot"><span className="up">{success.toFixed(1)}% 成功</span><span>·</span><span>{fmtInt(summary.failedRequests)} 次失败</span></div></div>
              <div className="kpi"><div className="kpi-top"><span className="kpi-label">令牌用量</span><span className="kpi-icon"><Icon name="tokens" /></span></div><div className="kpi-value">{fmtTokens(summary.totalTokens)}</div><div className="kpi-foot"><span>输入 {fmtTokens(summary.inputTokens)}</span><span>→</span><span>输出 {fmtTokens(summary.outputTokens)}</span></div></div>
              <div className="kpi"><div className="kpi-top"><span className="kpi-label">估算成本</span><span className="kpi-icon"><Icon name="cost" /></span></div><div className="kpi-value">{fmtCost(summary.costUsd)}</div><div className="kpi-foot"><span>{fmtInt(summary.pricedRequests)} 次已估算</span><span>· 按 models.dev 定价</span></div></div>
              <div className="kpi"><div className="kpi-top"><span className="kpi-label">平均延迟</span><span className="kpi-icon"><Icon name="latency" /></span></div><div className="kpi-value">{summary.avgLatencyMs !== null ? fmtDuration(summary.avgLatencyMs) : '—'}</div><div className="kpi-foot"><span>首字延迟平均</span><span className="violet">{summary.avgTtftMs !== null ? fmtDuration(summary.avgTtftMs) : '—'}</span></div></div>
            </div>
            <div className="analytics-grid">
              <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="trend" /> 时间趋势 · {RANGES[range]!.label} · {bucket === 'hour' ? '按小时' : '按天'}</div><div className="card-sub">悬停曲线查看该时段明细 · 共 {data.buckets.length} 个时间桶</div></div><div className="segmented" role="tablist" aria-label="趋势图指标">{([['requests', '请求次数'], ['tokens', '令牌用量'], ['cost', '估算成本']] as [TrendMetric, string][]).map(([m, label]) => <button key={m} className={metric === m ? 'active' : ''} onClick={() => setMetric(m)}>{label}</button>)}</div></div><TrendChart buckets={data.buckets} metric={metric} height={218} /><div className="chart-foot"><span>范围 <strong>{fmtDateTime(data.fromMs)}</strong> → <strong>{fmtDateTime(data.toMs)}</strong></span><span>按 <strong>{bucket === 'hour' ? '小时' : '天'}</strong> 对齐</span></div></section>
              <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="tokens" /> 令牌构成</div><div className="card-sub">未缓存输入、缓存读写与输出的占比</div></div></div><CategoricalDonut items={tokenItems} centerValue={fmtTokens(summary.totalTokens)} centerLabel="总令牌" unit=" 个" height={198} /><div className="stat-strip"><div><div className="s-label">缓存命中率（读取 / 输入）</div><div className="s-value">{input > 0 ? ((cacheRead / input) * 100).toFixed(1) : '0.0'}%</div></div><div><div className="s-label">推理令牌</div><div className="s-value">{fmtInt(summary.reasoningTokens || 0)}</div></div><div><div className="s-label">未缓存输入</div><div className="s-value">{fmtInt(uncached)}</div></div></div></section>
            </div>
            <div className="overview-section-head section-gap"><div><h2>分维度用量图表</h2><div className="section-kicker">受上方时间范围与服务商筛选影响；跨协议请求按进入网关的协议归类</div></div></div>
            <div className="charts-grid">
              <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="trend" /> 模型调用排行 · 前 10 名</div><div className="card-sub">按实际解析的上游模型归并，按请求次数排序；悬停查看令牌、成本与延迟</div></div></div><HorizontalRankChart items={modelItems} height={206} colorKey="cyan" unit="次" ariaLabel="模型调用次数排行" /></section>
              <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="link" /> 客户端协议分布</div><div className="card-sub">请求从哪种接口进入网关；悬停查看请求数与占比</div></div></div><CategoricalDonut items={protocolItems} centerValue={fmtInt(summary.requests)} centerLabel="总请求" unit=" 次" height={206} /></section>
              <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="latency" /> 响应延迟分布</div><div className="card-sub">按请求总延迟分档 · 包含上游耗时与流式传输时间</div></div></div><VerticalBarChart items={latencyItems} height={206} colorKey="blue" unit="次" ariaLabel="响应延迟分布" /></section>
              <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="cost" /> 估算成本构成</div><div className="card-sub">按输入、输出与缓存读写拆解估算费用；未计价或无用量请求不计入构成</div></div></div><CategoricalDonut items={costItems} centerValue={fmtCost(summary.costUsd)} centerLabel="估算总成本" unit=" 美元" height={198} /><div className="chart-foot"><span>已估算 <strong>{fmtInt(summary.pricedRequests)}</strong> 次</span><span>估算值不等于服务商账单</span></div></section>
              <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="requests" /> 客户端软件来源</div><div className="card-sub">从请求头识别的客户端调用排行；旧日志未记录来源时归为未知</div></div></div><HorizontalRankChart items={clientItems} height={200} colorKey="orange" unit="次" ariaLabel="客户端软件调用次数排行" /></section>
              <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="shield" /> 服务商结果质量</div><div className="card-sub">各服务商请求量与成功率在下方明细表中对比</div></div></div><div className="quality-summary"><div><strong>{fmtInt(summary.requests)}</strong><span>总请求</span></div><div><strong className="mint">{success.toFixed(1)}%</strong><span>整体成功率</span></div><div><strong className="rose">{fmtInt(summary.failedRequests)}</strong><span>失败请求</span></div><div><strong className="amber">{fmtInt(summary.usageUnknownRequests || 0)}</strong><span>上游未返回用量</span></div></div><div className="chart-foot"><span>失败包含上游错误与网关拒绝；客户端断开单独统计，不算作失败。</span></div></section>
            </div>
            <section className="card section-gap"><div className="card-header"><div><div className="card-title">服务商贡献明细</div><div className="card-sub">请求、令牌、估算成本与平均延迟 · 按请求量排序</div></div><span className="badge">{data.byProvider.length} 个路由目标</span></div>
              {data.byProvider.length === 0 ? <div className="empty-state"><div className="empty-icon">◇</div><strong>所选范围内没有请求</strong><p>调整时间范围、切换服务商筛选，或先发起一次请求。</p></div>
                : <div className="table-wrap"><table className="data-table analytics-table"><thead><tr><th>服务商</th><th className="num">请求</th><th>成功率</th><th className="num">输入令牌</th><th className="num">输出令牌</th><th className="num">总令牌</th><th className="num">估算成本</th><th className="num">平均延迟</th></tr></thead><tbody>
                  {data.byProvider.map((r: any, i: number) => { const rate = r.requests ? (r.successes / r.requests) * 100 : 0; return <tr key={i}><td><span className="cell-main">{r.providerName}</span>{r.providerId && <span className="cell-sub">{r.providerId}</span>}</td><td className="num">{fmtInt(r.requests)}<Bars value={(r.requests / Math.max(1, ...data.byProvider.map((x: any) => x.requests))) * 100} color={colors.cyan} /></td><td><span className={rate >= 95 ? 'mint' : rate >= 70 ? 'amber' : 'rose'}>{rate.toFixed(1)}%</span><span className="cell-sub">{fmtInt(r.successes)} 次成功 · {fmtInt(r.failed)} 次失败</span></td><td className="num">{fmtInt(r.inputTokens)}</td><td className="num">{fmtInt(r.outputTokens)}</td><td className="num">{fmtInt(r.totalTokens)}<span className="cell-sub">占总量 {((r.totalTokens / totalTokens) * 100).toFixed(1)}%</span></td><td className="num"><span className="cost-cell">{fmtCost(r.costUsd)}</span>{r.unpricedRequests > 0 && <span className="cell-sub">{fmtInt(r.unpricedRequests)} 条未计价或无用量</span>}</td><td className="num">{fmtDuration(r.avgLatencyMs)}</td></tr>; })}
                </tbody></table></div>}
            </section>
          </>}
      </div>
    </div>
  );
}
