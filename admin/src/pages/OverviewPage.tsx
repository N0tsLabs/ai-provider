import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Icon, type IconName } from '../icons';
import { CalendarHeatmap, CategoricalDonut, HorizontalRankChart, TrendChart, VerticalBarChart, type CalendarMetric, type TrendMetric } from '../components/Charts';
import { useChartPalette } from '../components/EChart';
import { CopyButton } from '../components/CopyButton';
import { QuotaCard } from '../components/QuotaCard';
import { useToast } from '../components/Toast';
import { fmtCost, fmtDuration, fmtInt, fmtShortTime, fmtTokens, maskGatewayKey, tzOffsetMinutes } from '../utils';

function Kpi({ label, value, unit, icon, foot, tone }: { label: string; value: any; unit?: string; icon: IconName; foot: any; tone: string }) {
  return <div className={`kpi tone-${tone}`}><div className="kpi-top"><span className="kpi-label">{label}</span><span className="kpi-icon"><Icon name={icon} /></span></div><div className="kpi-value">{value}{unit && <span className="unit">{unit}</span>}</div><div className="kpi-foot">{foot}</div></div>;
}
function Kpis({ summary, scopeLabel }: { summary: any; scopeLabel: string }) {
  const total = summary.requests || 0;
  const rate = total > 0 ? (summary.successRequests / total) * 100 : 0;
  const unpriced = (summary.unpricedPrices ?? summary.unpricedRequests ?? 0) + (summary.usageUnknownRequests || 0);
  return (
    <div className="kpi-grid">
      <Kpi label={`请求总次数 · ${scopeLabel}`} value={fmtInt(total)} icon="requests" tone="mint" foot={<><span className={rate >= 95 ? 'up' : 'down'}>{rate.toFixed(1)}% 成功</span><span>·</span><span>{fmtInt(summary.failedRequests)} 次错误{summary.disconnectedRequests ? ` · ${fmtInt(summary.disconnectedRequests)} 次断开` : ''}</span></>} />
      <Kpi label={`令牌用量 · ${scopeLabel}`} value={fmtTokens(summary.totalTokens)} unit={summary.totalTokens >= 10000 ? `共 ${fmtInt(summary.totalTokens)} 个` : '个'} icon="tokens" tone="cyan" foot={<><span>输入 {fmtTokens(summary.inputTokens)}</span><span>→</span><span>输出 {fmtTokens(summary.outputTokens)}</span></>} />
      <Kpi label={`估算成本 · ${scopeLabel}`} value={fmtCost(summary.costUsd)} icon="cost" tone="amber" foot={<><span>{fmtInt(summary.pricedRequests)} 次已估算</span>{unpriced > 0 ? <><span>·</span><span className="amber">{fmtInt(unpriced)} 次未计价或无用量</span></> : <><span>·</span><span>按 models.dev 定价估算</span></>}</>} />
      <Kpi label={`平均响应延迟 · ${scopeLabel}`} value={summary.avgLatencyMs !== null ? fmtDuration(summary.avgLatencyMs) : '—'} icon="latency" tone="violet" foot={<><span>流式首字平均</span><span className="violet">{summary.avgTtftMs !== null ? fmtDuration(summary.avgTtftMs) : '—'}</span><span>· 仅成功流式请求</span></>} />
    </div>
  );
}
export function ConnectionCard({ overview, providers, access }: { overview: any; providers: any[]; access: any }) {
  const origin = window.location.origin;
  const ready = providers.filter((p) => p.ready).length;
  const keys: string[] = access?.clientKeys || [];
  const endpoints = [
    { method: 'POST', path: '/v1/chat/completions', title: 'OpenAI 对话补全接口', desc: 'OpenAI 对话 · 工具调用 / 推理 / SSE 流式' },
    { method: 'POST', path: '/v1/responses', title: 'OpenAI 响应接口', desc: 'Codex 等编码代理使用的响应格式 · 支持流式与工具调用' },
    { method: 'POST', path: '/v1/messages', title: 'Anthropic 消息接口', desc: 'Claude 客户端对话接口 · system / thinking / tool_use / SSE' },
    { method: 'GET', path: '/v1/models', title: '合并模型列表', desc: 'Bearer → OpenAI 形状；x-api-key 或 anthropic-version → Anthropic 形状' },
  ];
  return (
    <section className="card connection-card" id="connectionCard">
      <div className="card-header"><div><div className="card-title"><Icon name="link" /> 接入地址 · 复制给其他应用使用</div><div className="card-sub">把下面的接口基址和网关密钥填进 OpenAI / Anthropic 客户端，就能调用这个网关上所有已启用模型。</div></div>{ready > 0 ? <span className="badge success dot">{ready} 个服务商就绪</span> : <span className="badge warn dot">尚无就绪服务商</span>}</div>
      <div className="connection-grid">
        <div className="conn-base openai"><div className="conn-base-top"><span className="conn-base-title"><span className="proto-badge">OpenAI</span> OpenAI 客户端 · 接口基址（baseURL）</span><CopyButton value={`${origin}/v1`} label="OpenAI 接口基址" /></div><div className="code-pill">{origin}/v1</div><div className="conn-base-desc">填进 <code>new OpenAI({'{ baseURL }'})</code>。客户端会在此前缀后追加 <code>/chat/completions</code> 或 <code>/responses</code>。认证头：<code>Authorization: Bearer &lt;网关密钥&gt;</code>。</div></div>
        <div className="conn-base claude"><div className="conn-base-top"><span className="conn-base-title"><span className="proto-badge claude">Claude</span> Anthropic 客户端 · 接口基址（baseURL）</span><CopyButton value={origin} label="Anthropic 接口基址" /></div><div className="code-pill">{origin}</div><div className="conn-base-desc">填进 <code>new Anthropic({'{ baseURL }'})</code>。这里<strong>不要带 /v1</strong>：客户端会自己追加 <code>/v1/messages</code>。认证头：<code>x-api-key: &lt;网关密钥&gt;</code>（也可用 Bearer）。</div></div>
      </div>
      <div className="endpoint-table"><div className="endpoint-table-title">完整端点 · 同一个网关、同一组客户端密钥</div>
        {endpoints.map((e) => <div className="endpoint-row" key={e.path}><span className={`method-badge ${e.method === 'GET' ? 'get' : 'post'}`}>{e.method}</span><span className="endpoint-path">{e.path}</span><span className="endpoint-desc"><strong>{e.title}</strong> · {e.desc}</span><CopyButton value={`${origin}${e.path}`} label={`${e.title} 完整地址`} /></div>)}
      </div>
      {ready === 0 && <div className="onboarding-line"><span>!</span><span>{providers.length === 0 ? '还没有配置服务商。以上入口地址已经固定，但需要先添加服务商、凭据并勾选模型，调用才会真正路由到上游。' : `已配置 ${providers.length} 个服务商，但暂时没有就绪的。请打开配置补齐凭据或修正提示的问题。`}</span><button type="button" className="btn btn-primary btn-sm" onClick={() => { location.hash = 'config'; }}>{providers.length === 0 ? '+ 添加第一个服务商' : '检查服务商配置'} →</button></div>}
      <div className="connection-subsection"><div className="connection-sub-title"><span>服务商专属接口</span><span className="badge">{fmtInt(providers.length)} 个入口 · 只走指定服务商</span></div>
        {providers.length > 0 ? <div className="provider-link-grid">{providers.map((p) => <div className="provider-link-card" key={p.id}><div className="provider-link-head"><span className="health-icon" style={{ width: 26, height: 26, fontSize: 10, borderRadius: 8 }}>{p.id.slice(0, 2).toUpperCase()}</span><span className="provider-link-name">{p.name || p.id}</span><span className="provider-link-id">{p.id}</span><span style={{ marginLeft: 'auto' }}>{p.ready ? <span className="badge success dot">就绪</span> : <span className="badge warn dot">未就绪</span>}</span></div><div className="provider-link-row"><small>OpenAI 客户端接口基址（填这个）</small><div className="code-copy-row"><span className="code-pill">{origin}/p/{encodeURIComponent(p.id)}/v1</span><CopyButton value={`${origin}/p/${encodeURIComponent(p.id)}/v1`} label={`${p.name || p.id} 专属 OpenAI 地址`} /></div></div><div className="provider-link-row"><small>Anthropic 客户端接口基址（不要加 /v1）</small><div className="code-copy-row"><span className="code-pill">{origin}/p/{encodeURIComponent(p.id)}</span><CopyButton value={`${origin}/p/${encodeURIComponent(p.id)}`} label={`${p.name || p.id} 专属 Anthropic 地址`} /></div></div>{!p.ready && <div className="provider-link-row"><small style={{ color: 'var(--amber)' }}>尚不可调用：{p.issues?.[0] || '未配置凭据或端点'}</small></div>}</div>)}</div>
          : <div className="quota-empty"><span>i</span><span>每添加一个服务商，这里会自动生成它的专属 OpenAI / Anthropic 入口。统一入口按优先级/权重自动选路；专属入口强制指定服务商。 <button type="button" className="inline-link-btn" onClick={() => { location.hash = 'config'; }}>去添加服务商 →</button></span></div>}
      </div>
      <div className="connection-foot"><div><strong style={{ color: 'var(--text-soft)' }}>客户端认证密钥（网关密钥，不是上游密钥）：</strong><div className="key-copy-list" style={{ marginTop: 6 }}>{keys.length ? keys.map((k, i) => <span className="key-chip" key={i}><code>{maskGatewayKey(k)}</code><CopyButton value={k} label={`客户端密钥 ${i + 1}`} /></span>) : <span className="muted">未配置客户端密钥</span>}</div></div><div style={{ textAlign: 'right' }}><div className="auth-hints"><span className="auth-hint"><b>Authorization:</b> Bearer &lt;密钥&gt;</span><span className="auth-hint"><b>x-api-key:</b> &lt;密钥&gt;</span></div><div style={{ marginTop: 8 }}>模型列表当前 <strong style={{ color: 'var(--mint)' }}>{fmtInt(overview.providers.modelsEnabled)}</strong> 个已启用模型</div></div></div>
    </section>
  );
}
function HealthList({ providers }: { providers: any[] }) {
  if (!providers.length) return <div className="empty-state"><div className="empty-icon">◇</div><strong>还没有服务商</strong><p>在「服务商与模型」里添加服务商并填入凭据后即可开始路由。</p></div>;
  return <div className="health-list">{providers.map((p) => { const h = p.health; return <div className="health-row" key={p.id}><div className="health-icon">{p.id.slice(0, 2).toUpperCase()}</div><div style={{ minWidth: 0 }}><div className="health-name">{p.name}</div><div className="health-meta">{p.ready ? `${p.modelsEnabled} 个模型 · ${h.attempts} 次尝试` : (p.issues?.[0] || '未就绪')}</div></div><div className="health-rate"><span className={`health-dot ${h.status}`} />{h.attempts > 0 && h.successRate !== null ? `${Math.round(h.successRate * 100)}%` : '—'}</div></div>; })}</div>;
}

type Scope = 'today' | 'week' | 'month';
const SCOPES: Array<{ id: Scope; label: string; hint: string }> = [
  { id: 'today', label: '今日', hint: '本地自然日 · 从 00:00 至今' },
  { id: 'week', label: '本周', hint: '周一起算 · 至当前时刻' },
  { id: 'month', label: '本月', hint: '本月 1 日起 · 至当前时刻' },
];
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

export function OverviewPage({ tick, onOverview }: { tick: number; onOverview: (o: any) => void }) {
  const { toast } = useToast();
  const colors = useChartPalette();
  const [data, setData] = useState<any>({ periods: null, calendar: null, providers: [], quota: null });
  const [scope, setScope] = useState<Scope>('month');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [calMetric, setCalMetric] = useState<CalendarMetric>('requests');
  const [trendMetric, setTrendMetric] = useState<TrendMetric>('requests');
  const [quotaBusy, setQuotaBusy] = useState(false);
  const loadQuota = useCallback(async (force = false, silent = false) => {
    try {
      const quota = await api(`/admin/api/quota${force ? '?refresh=1' : ''}`);
      setData((d: any) => ({ ...d, quota }));
    } catch (e) { if (!silent) toast((e as Error).message, 'err'); }
  }, [toast]);
  useEffect(() => {
    const controller = new AbortController();
    const now = Date.now();
    const tz = tzOffsetMinutes();
    // Start boundaries are local calendar boundaries expressed as epoch values.
    const local = new Date(now + tz * 60000);
    const y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate();
    const startToday = Date.UTC(y, m, d) - tz * 60000;
    const mondayOffset = (local.getUTCDay() + 6) % 7;
    const startWeek = Date.UTC(y, m, d - mondayOffset) - tz * 60000;
    const startMonth = Date.UTC(y, m, 1) - tz * 60000;
    const statsFor = (from: number, bucket: 'hour' | 'day') => {
      const p = new URLSearchParams({ bucket, from: String(from), to: String(now), tz_offset: String(tz) });
      return api(`/admin/api/stats?${p}`, { signal: controller.signal });
    };
    const cp = new URLSearchParams({ from: String(now - 365 * 86400000), to: String(now), tz_offset: String(tz) });
    setLoading(true); setError('');
    Promise.all([
      api('/admin/api/overview', { signal: controller.signal }),
      statsFor(startToday, 'hour'),
      statsFor(startWeek, 'day'),
      statsFor(startMonth, 'day'),
      api(`/admin/api/calendar?${cp}`, { signal: controller.signal }),
      api('/admin/api/providers', { signal: controller.signal }),
      api('/admin/api/quota', { signal: controller.signal }),
    ]).then(([overview, today, week, month, calendar, providersData, quota]) => {
      onOverview(overview);
      setData({ periods: { today, week, month }, calendar, providers: providersData.providers, quota });
      setLoading(false);
    }).catch((e) => { if ((e as Error).name !== 'AbortError' && (e as any).status !== 401) { setError((e as Error).message); setLoading(false); } });
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);
  if (loading) return <><div className="period-grid">{[0, 1, 2].map((i) => <div key={i} className="skeleton" style={{ height: 152, borderRadius: 16 }} />)}</div><div className="kpi-grid">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton kpi" />)}</div><div className="card cal-card"><div className="card-header"><div><div className="card-title">年度用量日历</div></div></div><div className="skeleton skeleton-line" style={{ height: 120 }} /></div></>;
  if (error) return <div className="card load-error"><strong>总览数据加载失败</strong><span>{error}</span><button className="btn" onClick={() => location.reload()}>重新加载</button></div>;
  const { periods, calendar, providers, quota } = data;
  const period = periods[scope];
  const summary = period.summary;
  const scopeLabel = SCOPES.find((s) => s.id === scope)?.label || '';
  const refreshQuota = async () => { setQuotaBusy(true); await loadQuota(true); setQuotaBusy(false); toast('额度卡片已刷新', 'ok', 2200); };

  const input = summary.inputTokens || 0;
  const cacheRead = summary.cacheReadTokens || 0;
  const cacheWrite = summary.cacheWriteTokens || 0;
  const output = summary.outputTokens || 0;
  const uncached = Math.max(0, input - cacheRead - cacheWrite);
  const tokenItems = [
    { name: '未缓存输入', value: uncached, color: colors.cyan },
    { name: '缓存读取', value: cacheRead, color: colors.green },
    ...(cacheWrite > 0 ? [{ name: '缓存写入', value: cacheWrite, color: colors.yellow }] : []),
    { name: '输出', value: output, color: colors.purple },
  ];
  const tokenTotal = tokenItems.reduce((sum, item) => sum + item.value, 0);
  const outcomeItems = [
    { name: '成功', value: summary.successRequests || 0, color: colors.green },
    { name: '失败', value: summary.failedRequests || 0, color: colors.red },
    { name: '客户端断开', value: summary.disconnectedRequests || 0, color: colors.yellow },
  ];
  const protocolItems = (period.byProtocol || []).map((item: any, index: number) => ({
    name: PROTOCOL_NAMES[item.protocol] || item.protocol || '其他协议',
    value: item.requests || 0,
    color: colors.series[index % colors.series.length],
  }));
  const costItems = [
    { name: '未缓存输入', value: summary.inputCostUsd || 0, color: colors.cyan },
    { name: '输出', value: summary.outputCostUsd || 0, color: colors.purple },
    { name: '缓存读取', value: summary.cacheReadCostUsd || 0, color: colors.green },
    { name: '缓存写入', value: summary.cacheWriteCostUsd || 0, color: colors.yellow },
  ];
  const modelItems = [...(period.byModel || [])]
    .sort((a: any, b: any) => b.requests - a.requests || b.totalTokens - a.totalTokens)
    .slice(0, 8)
    .map((item: any) => ({
      name: item.model,
      value: item.requests,
      secondary: `${fmtTokens(item.totalTokens)} 个令牌 · 估算 ${fmtCost(item.costUsd)} · 平均 ${fmtDuration(item.avgLatencyMs)}`,
    }));
  const providerItems = [...(period.byProvider || [])]
    .sort((a: any, b: any) => b.requests - a.requests)
    .slice(0, 8)
    .map((item: any) => ({
      name: item.providerName || '未路由',
      value: item.requests,
      secondary: `${fmtTokens(item.totalTokens)} 个令牌 · 估算 ${fmtCost(item.costUsd)} · 平均 ${fmtDuration(item.avgLatencyMs)}`,
    }));
  const clientItems = [...(period.byClient || [])]
    .sort((a: any, b: any) => b.requests - a.requests)
    .slice(0, 8)
    .map((item: any) => ({
      name: item.client,
      value: item.requests,
      secondary: `成功 ${fmtInt(item.successes)} 次 · 失败 ${fmtInt(item.failed)} 次 · ${fmtTokens(item.totalTokens)} 个令牌 · 估算 ${fmtCost(item.costUsd)}`,
    }));
  const latencyItems = (period.byLatency || []).map((item: any) => ({
    name: LATENCY_NAMES[item.id] || item.id,
    value: item.requests || 0,
  }));

  return (
    <>
      <div className="period-grid" role="group" aria-label="选择用量统计周期">
        {SCOPES.map((item) => {
          const s = periods[item.id].summary;
          const total = s.requests || 0;
          const rate = total > 0 ? (s.successRequests / total) * 100 : 0;
          const active = scope === item.id;
          return (
            <button type="button" key={item.id} className={`period-card${active ? ' active' : ''}`} aria-pressed={active} onClick={() => setScope(item.id)} data-period={item.id}>
              <div className="period-card-head"><span className="period-label">{item.label}</span>{active && <span className="period-current">正在查看</span>}</div>
              <div className="period-hint">{item.hint}</div>
              <div className="period-main"><strong>{fmtInt(total)}</strong><span>次请求</span></div>
              <div className="period-meta">
                <span><i>令牌</i><b>{fmtTokens(s.totalTokens)}</b></span>
                <span><i>估算成本</i><b>{fmtCost(s.costUsd)}</b></span>
                <span><i>成功率</i><b className={rate >= 95 ? 'mint' : rate >= 70 ? 'amber' : 'rose'}>{total ? `${rate.toFixed(1)}%` : '—'}</b></span>
              </div>
            </button>
          );
        })}
      </div>
      <div className="overview-period-note"><span>当前统计范围：<strong>{scopeLabel}</strong></span><span>以下指标、趋势和排行均跟随所选周期；日历始终展示最近一年。</span></div>
      <Kpis summary={summary} scopeLabel={scopeLabel} />
      <div className="split-main section-gap">
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="trend" /> {scopeLabel}用量趋势</div><div className="card-sub">{scope === 'today' ? '按小时聚合' : '按天聚合'} · 悬停曲线查看请求、令牌、成本与延迟明细</div></div><div className="segmented" role="tablist" aria-label="趋势图指标">{(['requests', 'tokens', 'cost'] as TrendMetric[]).map((m) => <button key={m} className={trendMetric === m ? 'active' : ''} onClick={() => setTrendMetric(m)}>{m === 'requests' ? '请求次数' : m === 'tokens' ? '令牌用量' : '估算成本'}</button>)}</div></div><TrendChart buckets={period.buckets} metric={trendMetric} /><div className="chart-foot"><span>区间总计 <strong>{fmtInt(summary.requests)}</strong> 次请求</span><span><strong>{fmtInt(summary.totalTokens)}</strong> 个令牌</span><span>估算 <strong>{fmtCost(summary.costUsd)}</strong></span><span>定价来源 models.dev</span></div></section>
        <section className="card"><div className="card-header"><div><div className="card-title"><Icon name="shield" /> 服务商健康</div><div className="card-sub">最近 24 小时真实请求结果 · 不主动产生探测费用</div></div></div><HealthList providers={providers} /></section>
      </div>
      <section className="card cal-card section-gap">
        <div className="card-header"><div><div className="card-title"><Icon name="calendar" /> 年度用量日历</div><div className="card-sub">最近一年每日调用强度 · 当天用量越多，格子颜色越深</div></div><div className="segmented" role="tablist" aria-label="日历着色指标">{(['requests', 'tokens', 'cost'] as CalendarMetric[]).map((m) => <button key={m} className={calMetric === m ? 'active' : ''} onClick={() => setCalMetric(m)}>{m === 'requests' ? '请求次数' : m === 'tokens' ? '令牌用量' : '估算成本'}</button>)}</div></div>
        <CalendarHeatmap calendar={calendar} metric={calMetric} />
      </section>
      <div className="overview-section-head section-gap"><div><h2>{scopeLabel}用量洞察</h2><div className="section-kicker">从模型、服务商、客户端、协议、结果、延迟与成本多个维度观察使用情况</div></div><span className="badge info dot">共 {fmtInt(period.byModel?.length || 0)} 个模型有记录</span></div>
      <div className="charts-grid overview-charts">
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="trend" /> 模型调用排行 · 前 8 名</div><div className="card-sub">按实际解析的上游模型归并，按请求次数排序；悬停查看令牌、成本与延迟</div></div></div><HorizontalRankChart items={modelItems} height={272} colorKey="cyan" unit="次" ariaLabel={`${scopeLabel}模型调用次数排行`} /></section>
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="shield" /> 服务商调用排行</div><div className="card-sub">请求最终由哪个服务商完成；按请求次数排序，悬停查看令牌、估算成本与平均延迟</div></div></div><HorizontalRankChart items={providerItems} height={272} colorKey="green" unit="次" ariaLabel={`${scopeLabel}服务商调用次数排行`} /></section>
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="tokens" /> 令牌构成</div><div className="card-sub">未缓存输入、缓存读写与输出的占比</div></div></div><CategoricalDonut items={tokenItems} centerValue={fmtTokens(summary.totalTokens || tokenTotal)} centerLabel="总令牌" unit=" 个" height={280} /><div className="stat-strip"><div><div className="s-label">缓存命中率（读取 / 输入）</div><div className="s-value">{input > 0 ? ((cacheRead / input) * 100).toFixed(1) : '0.0'}%</div></div><div><div className="s-label">推理令牌</div><div className="s-value">{fmtInt(summary.reasoningTokens || 0)}</div></div><div><div className="s-label">未缓存输入</div><div className="s-value">{fmtInt(uncached)}</div></div></div></section>
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="shield" /> 请求结果构成</div><div className="card-sub">成功、失败与客户端主动断开，一眼看出稳定性；悬停查看占比</div></div></div><CategoricalDonut items={outcomeItems} centerValue={fmtInt(summary.requests)} centerLabel="总请求" unit=" 次" height={280} /></section>
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="link" /> 客户端协议分布</div><div className="card-sub">请求从哪种接口进入网关；跨协议转换会在网关内部完成</div></div></div><CategoricalDonut items={protocolItems} centerValue={fmtInt(summary.requests)} centerLabel="总请求" unit=" 次" height={280} /></section>
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="requests" /> 客户端软件来源</div><div className="card-sub">从请求头识别的客户端调用排行；旧日志未记录来源时归为未知</div></div></div><HorizontalRankChart items={clientItems} height={272} colorKey="orange" unit="次" ariaLabel={`${scopeLabel}客户端软件调用次数排行`} /></section>
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="latency" /> 响应延迟分布</div><div className="card-sub">按请求总延迟分档 · 包含上游耗时与流式传输时间</div></div></div><VerticalBarChart items={latencyItems} height={280} colorKey="blue" unit="次" ariaLabel={`${scopeLabel}响应延迟分布`} /></section>
        <section className="card chart-card"><div className="card-header"><div><div className="card-title"><Icon name="cost" /> 估算成本构成</div><div className="card-sub">按输入、输出与缓存读写拆解估算费用；未计价或无用量请求不计入构成</div></div></div><CategoricalDonut items={costItems} centerValue={fmtCost(summary.costUsd)} centerLabel="估算总成本" unit=" 美元" height={280} /><div className="chart-foot"><span>已估算 <strong>{fmtInt(summary.pricedRequests)}</strong> 次</span><span>定价来源 models.dev · 估算值不等于服务商账单</span></div></section>
      </div>
      {providers.length > 0 && <>
        <div className="quota-section-head"><div><h2>已配置服务商的额度</h2><div className="section-kicker">只展示你配置过的服务商 · {quota?.fetchedAt ? `快照 ${fmtShortTime(quota.fetchedAt)}` : '正在同步…'}</div></div><button className={`btn btn-sm${quotaBusy ? ' spin' : ''}`} disabled={quotaBusy} onClick={() => void refreshQuota()}><Icon name="refresh" size={15} /><span>刷新额度</span></button></div>
        <div className="quota-grid">{(quota?.cards || []).map((c: any) => <QuotaCard key={c.providerId} card={c} />)}</div>
        <div className="section-kicker" style={{ marginTop: 10 }}>卡片底部显示本网关近 24 小时本地用量；上游失败时保留上次成功快照并注明原因。</div>
      </>}
    </>
  );
}
