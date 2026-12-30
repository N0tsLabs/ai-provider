import { useEffect, useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { CalendarHeatmap, CategoricalDonut, HorizontalRankChart, TrendChart, VerticalBarChart, type CalendarMetric, type TrendMetric } from '../components/Charts';
import { useChartPalette } from '../components/EChart';
import { CopyButton } from '../components/CopyButton';
import { useToast } from '../components/Toast';
import { fmtCost, fmtDuration, fmtInt, fmtMoney, fmtTokens, maskGatewayKey, providerPalette, tzOffsetMinutes } from '../utils';

function UsageMetric({ label, value, unit, foot, title }: { label: string; value: any; unit?: string; foot: any; title?: string }) {
  return <div className="ov-metric" title={title}>
    <span className="ov-metric-label">{label}</span>
    <div className="ov-metric-value">{value}{unit && <small>{unit}</small>}</div>
    <span className="ov-metric-foot">{foot}</span>
  </div>;
}

function BalanceList({ cards, providers }: { cards: any[]; providers: any[] }) {
  if (!cards.length) return <div className="ov-balance-empty">还没有配置服务商，去「服务商」页面添加。</div>;
  const health = new Map<string, any>(providers.map((p: any) => [p.id, p.health]));
  return <div className="ov-balance-list">{cards.map((card: any) => {
    const id = String(card.providerId || '');
    const provider = providers.find((p: any) => p.id === id);
    const name = card.providerName || provider?.name || id;
    const [a, b, text] = providerPalette(id);
    const iconStyle = { '--pc-a': a, '--pc-b': b, '--pc-a-soft': `${a}33`, '--pc-b-soft': `${b}22`, '--pc-text': text } as any;
    const data = card.data || {};
    const plan = data.plan && typeof data.plan === 'object' ? data.plan : null;
    const planName = typeof data.plan === 'string' ? data.plan : plan?.name;
    const windows: any[] = Array.isArray(data.windows) ? data.windows : [];
    const h = health.get(id);
    const healthTitle = h ? `最近 24 小时健康状态：${h.status}${h.attempts > 0 && h.successRate !== null ? ` · ${Math.round(h.successRate * 100)}% 成功（${h.attempts} 次）` : ''}` : '';
    const rowDetails = [
      card.source ? `来源：${card.source}` : '',
      plan?.renewsAt ? `续期：${new Date(plan.renewsAt).toLocaleDateString('zh-CN')}` : '',
      card.fetchedAt ? `更新于 ${new Date(card.fetchedAt).toLocaleString('zh-CN', { hour12: false })}` : '',
      card.error || '',
    ].filter(Boolean).join('\n');
    const statusNote = card.status === 'unsupported' ? '暂无余额查询'
      : card.status === 'unconfigured' ? '未配置凭据'
        : card.status === 'error' ? '查询失败'
          : card.status === 'partial' ? '部分窗口' : '';
    const noteClass = card.status === 'error' ? ' bad' : card.status === 'unsupported' || card.status === 'partial' ? ' warn' : '';
    return <div className={`ov-balance-row${card.status === 'error' ? ' bad' : ''}`} key={id} title={rowDetails || undefined}>
      <div className="ov-balance-avatar">
        <div className="config-provider-icon" style={iconStyle}>{id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || 'AI'}</div>
        {h && <span className={`health-dot ${h.status} ov-balance-health`} title={healthTitle} />}
      </div>
      <div className="ov-balance-body">
        <div className="ov-balance-name-line">
          <strong title={name}>{name}</strong>
          {planName && <span className="ov-balance-plan">{planName}</span>}
        </div>
        {windows.length > 0 && <div className="ov-balance-windows">
          {windows.slice(0, 3).map((w: any) => {
            const pct = w.percent === null || w.percent === undefined ? null : Math.max(0, Math.min(100, Number(w.percent)));
            const detail = [
              `${w.label}: ${w.unlimited ? '不限量' : pct === null ? '—' : `已用 ${Number(pct.toFixed(1))}%`}`,
              w.remaining !== null && w.remaining !== undefined && !w.unlimited ? `剩余 ${Number(Number(w.remaining).toFixed(1))}${w.unit === 'percent' ? '%' : ` ${w.unit}`}` : '',
              w.resetsAt ? `${new Date(w.resetsAt).toLocaleString('zh-CN', { hour12: false })} 重置` : '',
            ].filter(Boolean).join(' · ');
            return <span key={w.id} className={`ov-win${pct !== null && pct >= 90 ? ' danger' : pct !== null && pct >= 75 ? ' warn' : ''}`} title={detail}>
              <i>{w.label}</i><b>{w.unlimited ? '∞' : pct === null ? '—' : `${Number(pct.toFixed(1))}%`}</b>
            </span>;
          })}
          {windows.length > 3 && <span className="ov-win-more" title={windows.slice(3).map((w: any) => w.label).join('、')}>+{windows.length - 3}</span>}
        </div>}
      </div>
      {data.balance
        ? <div className="ov-balance-amount"><strong>{fmtMoney(data.balance.total, data.balance.currency || 'USD')}</strong><span>{data.balance.label || '余额'}</span></div>
        : statusNote ? <span className={`ov-balance-note${noteClass}`} title={card.error || undefined}>{statusNote}</span> : null}
    </div>;
  })}</div>;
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
type Scope = 'today' | 'week' | 'month';
const SCOPES: Array<{ id: Scope; label: string; hint: string }> = [
  { id: 'today', label: '今日', hint: '本地自然日 · 从 00:00 至今' },
  { id: 'week', label: '本周', hint: '周一起算 · 至当前时刻' },
  { id: 'month', label: '本月', hint: '本月 1 日起 · 至当前时刻' },
];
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
  if (loading) return <>
    <div className="ov-top"><div className="skeleton" style={{ height: 330, borderRadius: 'var(--radius)' }} /><div className="skeleton" style={{ height: 330, borderRadius: 'var(--radius)' }} /></div>
    <div className="ov-insight-grid section-gap">{[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton" style={{ height: 230, borderRadius: 'var(--radius)' }} />)}</div>
  </>;
  if (error) return <div className="card load-error"><strong>总览数据加载失败</strong><span>{error}</span><button className="btn" onClick={() => location.reload()}>重新加载</button></div>;
  const { periods, calendar, providers, quota } = data;
  const period = periods[scope];
  const summary = period.summary;
  const scopeLabel = SCOPES.find((s) => s.id === scope)?.label || '';
  const scopeHint = SCOPES.find((s) => s.id === scope)?.hint || '';
  async function refreshQuota() {
    if (quotaBusy) return;
    setQuotaBusy(true);
    try {
      const fresh = await api('/admin/api/quota?refresh=1');
      setData((current: any) => ({ ...current, quota: fresh }));
      toast('服务商余额已刷新', 'ok', 2000);
    } catch (e) {
      toast(`刷新余额失败：${(e as Error).message}`, 'err', 3500);
    } finally {
      setQuotaBusy(false);
    }
  }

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
  const costItems = [
    { name: '未缓存输入', value: summary.inputCostUsd || 0, color: colors.cyan },
    { name: '输出', value: summary.outputCostUsd || 0, color: colors.purple },
    { name: '缓存读取', value: summary.cacheReadCostUsd || 0, color: colors.green },
    { name: '缓存写入', value: summary.cacheWriteCostUsd || 0, color: colors.yellow },
  ];
  const modelItems = [...(period.byModel || [])]
    .sort((a: any, b: any) => b.requests - a.requests || b.totalTokens - a.totalTokens)
    .slice(0, 6)
    .map((item: any) => ({
      name: item.model,
      value: item.requests,
      secondary: `${fmtTokens(item.totalTokens)} 个令牌 · 估算 ${fmtCost(item.costUsd)} · 平均 ${fmtDuration(item.avgLatencyMs)}`,
    }));
  const providerItems = [...(period.byProvider || [])]
    .sort((a: any, b: any) => b.requests - a.requests)
    .slice(0, 6)
    .map((item: any) => ({
      name: item.providerName || '未路由',
      value: item.requests,
      secondary: `${fmtTokens(item.totalTokens)} 个令牌 · 估算 ${fmtCost(item.costUsd)} · 平均 ${fmtDuration(item.avgLatencyMs)}`,
    }));
  const clientItems = [...(period.byClient || [])]
    .sort((a: any, b: any) => b.requests - a.requests)
    .slice(0, 6)
    .map((item: any) => ({
      name: item.client,
      value: item.requests,
      secondary: `成功 ${fmtInt(item.successes)} 次 · 失败 ${fmtInt(item.failed)} 次 · ${fmtTokens(item.totalTokens)} 个令牌 · 估算 ${fmtCost(item.costUsd)}`,
    }));
  const latencyItems = (period.byLatency || []).map((item: any) => ({
    name: LATENCY_NAMES[item.id] || item.id,
    value: item.requests || 0,
  }));

  const total = summary.requests || 0;
  const success = summary.successRequests || 0;
  const failed = summary.failedRequests || 0;
  const disconnected = summary.disconnectedRequests || 0;
  const successRate = total > 0 ? (success / total) * 100 : 0;
  const unpriced = (summary.unpricedPrices ?? summary.unpricedRequests ?? 0) + (summary.usageUnknownRequests || 0);
  return (
    <>
      <div className="ov-top">
        <section className="card ov-usage-card">
          <div className="ov-card-head">
            <div className="ov-card-title"><Icon name="trend" size={15} /> 用量概览</div>
            <div className="segmented" role="group" aria-label="选择用量统计周期">
              {SCOPES.map((item) => <button type="button" key={item.id} className={scope === item.id ? 'active' : ''} aria-pressed={scope === item.id} onClick={() => setScope(item.id)} data-period={item.id}>{item.label}</button>)}
            </div>
          </div>
          <div className="ov-metrics">
            <UsageMetric label="请求数" value={fmtInt(total)} foot={`成功 ${fmtInt(success)}${failed ? ` · 失败 ${fmtInt(failed)}` : ''}${disconnected ? ` · 断开 ${fmtInt(disconnected)}` : ''}`} title={`${scopeLabel} ${fmtInt(total)} 次请求`} />
            <UsageMetric label="成功率" value={total > 0 ? `${successRate.toFixed(1)}%` : '—'} foot={`失败 ${fmtInt(failed)}${disconnected ? ` · 断开 ${fmtInt(disconnected)}` : ''}`} title={`${fmtInt(success)} 次成功 / ${fmtInt(total)} 次请求`} />
            <UsageMetric label="令牌用量" value={fmtTokens(summary.totalTokens)} foot={`入 ${fmtTokens(input)} · 出 ${fmtTokens(output)}`} title={`${fmtInt(summary.totalTokens || 0)} 个令牌：输入 ${fmtInt(input)}，输出 ${fmtInt(output)}`} />
            <UsageMetric label="估算成本" value={fmtCost(summary.costUsd)} foot={`${fmtInt(summary.pricedRequests || 0)} 次已估算${unpriced ? ` · ${fmtInt(unpriced)} 未计价` : ''}`} title="按 models.dev 定价估算；未计价或无用量请求不计入" />
            <UsageMetric label="平均延迟" value={summary.avgLatencyMs !== null && summary.avgLatencyMs !== undefined ? fmtDuration(summary.avgLatencyMs) : '—'} foot={`首字 ${summary.avgTtftMs !== null && summary.avgTtftMs !== undefined ? fmtDuration(summary.avgTtftMs) : '—'}`} title="成功请求平均总延迟；首字延迟仅统计成功流式请求" />
          </div>
          <div className="ov-trend-head">
            <span className="ov-section-label">{scopeLabel}用量趋势</span>
            <div className="segmented" role="tablist" aria-label="趋势图指标">
              {(['requests', 'tokens', 'cost'] as TrendMetric[]).map((m) => <button key={m} className={trendMetric === m ? 'active' : ''} onClick={() => setTrendMetric(m)}>{m === 'requests' ? '请求次数' : m === 'tokens' ? '令牌用量' : '估算成本'}</button>)}
            </div>
          </div>
          <TrendChart buckets={period.buckets} metric={trendMetric} height={178} />
          <div className="ov-trend-foot"><span>{scopeLabel} · {scopeHint}</span><span>估算按 models.dev 定价</span></div>
        </section>
        <section className="card ov-balance-card">
          <div className="ov-card-head">
            <div className="ov-card-title"><Icon name="shield" size={15} /> 服务商余额</div>
            <div className="ov-card-actions">
              <button type="button" className={`btn btn-sm${quotaBusy ? ' spin' : ''}`} disabled={quotaBusy} onClick={() => void refreshQuota()}><Icon name="refresh" size={13} />刷新</button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => { location.hash = 'config'; }}>管理</button>
            </div>
          </div>
          <BalanceList cards={quota?.cards || []} providers={providers} />
        </section>
      </div>
      <div className="ov-section-head"><div><h2>{scopeLabel}用量明细</h2></div><span>按模型、服务商、客户端与成本拆分 · 悬停图表查看详情</span></div>
      <div className="ov-insight-grid">
        <section className="card ov-insight-card"><div className="ov-insight-title"><span><Icon name="trend" size={14} /> 模型调用 Top 6</span><small>{fmtInt(period.byModel?.length || 0)} 个模型</small></div><HorizontalRankChart items={modelItems} height={188} colorKey="cyan" unit="次" ariaLabel={`${scopeLabel}模型调用次数排行`} /></section>
        <section className="card ov-insight-card"><div className="ov-insight-title"><span><Icon name="shield" size={14} /> 服务商调用 Top 6</span><small>{fmtInt(period.byProvider?.length || 0)} 个服务商</small></div><HorizontalRankChart items={providerItems} height={188} colorKey="green" unit="次" ariaLabel={`${scopeLabel}服务商调用次数排行`} /></section>
        <section className="card ov-insight-card"><div className="ov-insight-title"><span><Icon name="requests" size={14} /> 客户端软件 Top 6</span><small>{fmtInt(period.byClient?.length || 0)} 个来源</small></div><HorizontalRankChart items={clientItems} height={188} colorKey="orange" unit="次" ariaLabel={`${scopeLabel}客户端软件调用次数排行`} /></section>
        <section className="card ov-insight-card"><div className="ov-insight-title"><span><Icon name="tokens" size={14} /> 令牌构成</span><small>共 {fmtTokens(summary.totalTokens || tokenTotal)} 个</small></div><CategoricalDonut items={tokenItems} centerValue={fmtTokens(summary.totalTokens || tokenTotal)} centerLabel="总令牌" unit=" 个" height={180} /><div className="ov-mini-strip"><span>缓存命中 <strong>{input > 0 ? ((cacheRead / input) * 100).toFixed(1) : '0.0'}%</strong></span><span>推理 <strong>{fmtInt(summary.reasoningTokens || 0)}</strong></span><span>未缓存 <strong>{fmtInt(uncached)}</strong></span></div></section>
        <section className="card ov-insight-card"><div className="ov-insight-title"><span><Icon name="cost" size={14} /> 估算成本构成</span><small>{fmtInt(summary.pricedRequests || 0)} 次已估算</small></div><CategoricalDonut items={costItems} centerValue={fmtCost(summary.costUsd)} centerLabel="估算总成本" unit=" 美元" height={180} /><div className="ov-mini-strip"><span>估算 <strong>{fmtCost(summary.costUsd)}</strong></span><span>未计价或无用量 <strong>{fmtInt(unpriced)}</strong> 次</span></div></section>
        <section className="card ov-insight-card"><div className="ov-insight-title"><span><Icon name="latency" size={14} /> 响应延迟分布</span><small>总延迟分档</small></div><VerticalBarChart items={latencyItems} height={188} colorKey="blue" unit="次" ariaLabel={`${scopeLabel}响应延迟分布`} /></section>
      </div>
      <section className="card cal-card ov-cal-card">
        <div className="card-header"><div><div className="card-title"><Icon name="calendar" size={15} /> 年度用量日历</div><div className="card-sub">最近一年每日调用强度 · 当天用量越多，格子颜色越深</div></div><div className="segmented" role="tablist" aria-label="日历着色指标">{(['requests', 'tokens', 'cost'] as CalendarMetric[]).map((m) => <button key={m} className={calMetric === m ? 'active' : ''} onClick={() => setCalMetric(m)}>{m === 'requests' ? '请求次数' : m === 'tokens' ? '令牌用量' : '估算成本'}</button>)}</div></div>
        <CalendarHeatmap calendar={calendar} metric={calMetric} />
      </section>
    </>
  );
}
