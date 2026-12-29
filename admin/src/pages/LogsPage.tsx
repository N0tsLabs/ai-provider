import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { SelectField } from '../components/SelectField';
import { Icon } from '../icons';
import { CLIENT_PROTOCOLS, PRICING_META, UPSTREAM_PROTOCOLS, fmtCost, fmtDateTime, fmtDuration, fmtInt, fmtShortTime, fmtTokens } from '../utils';

function statusInfo(log: any) {
  let cls = 'ok', suffix = '';
  if (log.outcome === 'client_disconnected') { cls = 'warn'; suffix = '客户端断开'; }
  else if (log.outcome === 'error' && log.statusCode < 400) { cls = 'warn'; suffix = '流错误'; }
  else if (log.statusCode >= 500) { cls = 'err'; if (log.outcome === 'error') suffix = '上游失败'; }
  else if (log.statusCode >= 400) { cls = 'err'; if (log.outcome === 'error') suffix = '请求失败'; }
  return { cls, suffix };
}
function StatusCell({ log }: { log: any }) {
  const { cls, suffix } = statusInfo(log);
  return <><span className={`status-code ${cls}`}><span className="sc-dot" />{log.statusCode}</span>{suffix && <span className="cell-sub">{suffix}</span>}</>;
}
function DetailCell({ label, children, mono, full }: { label: string; children: any; mono?: boolean; full?: boolean }) {
  return <div className={`detail-cell${full ? ' full' : ''}`}><div className="detail-label">{label}</div><div className={`detail-value${mono ? ' mono' : ''}`}>{children}</div></div>;
}
function LogDetail({ log }: { log: any }) {
  const client: any = CLIENT_PROTOCOLS[log.clientProtocol] || { label: log.clientProtocol };
  const pricing = PRICING_META[log.pricingStatus] || { label: log.pricingStatus || '未知' };
  const inputTotal = log.inputTokens ?? 0, cacheRead = log.cacheReadTokens ?? 0, cacheWrite = log.cacheWriteTokens ?? 0, output = log.outputTokens ?? 0;
  const uncached = Math.max(0, inputTotal - cacheRead - cacheWrite), total = uncached + cacheRead + cacheWrite + output;
  return <>
    <div className="detail-hero"><span className={`proto-badge ${client.cls || ''}`}>{client.short || log.clientProtocol}</span><StatusCell log={log} /><span className={`badge${log.stream ? ' info' : ''}`}>{log.stream ? '流式（SSE）' : '非流式'}</span><span className={`badge${log.surface === 'provider' ? ' violet' : ''}`}>{log.surface === 'provider' ? '服务商专属入口' : '统一网关入口'}</span>{log.outcome === 'error' ? <span className="badge danger dot">失败</span> : log.outcome === 'client_disconnected' ? <span className="badge warn dot">客户端断开</span> : <span className="badge success dot">成功</span>}</div>
    {log.errorMessage && <div className="notice danger"><span>!</span><span><strong>{log.errorCode || log.errorType || '错误'}</strong> · {log.errorMessage}</span></div>}
    <div className="detail-section"><div className="detail-section-title">请求与路由</div><div className="detail-grid">
      <DetailCell label="请求 ID" mono full>{log.requestId}</DetailCell>
      <DetailCell label="开始时间">{fmtDateTime(log.ts)}</DetailCell><DetailCell label="客户端协议">{client.label || log.clientProtocol}</DetailCell>
      <DetailCell label="请求模型（客户端）" mono>{log.requestedModel}</DetailCell><DetailCell label="实际模型（上游）" mono>{log.resolvedModel || '—'}</DetailCell>
      <DetailCell label="最终服务商">{log.providerName || '—'} {log.providerId && <span className="muted mono">({log.providerId})</span>}</DetailCell><DetailCell label="上游协议">{UPSTREAM_PROTOCOLS[log.upstreamProtocol] || log.upstreamProtocol || '—'}</DetailCell>
      <DetailCell label="总延迟" mono>{fmtDuration(log.latencyMs)}</DetailCell><DetailCell label="首字延迟（TTFT）" mono>{log.ttftMs !== null && log.ttftMs !== undefined ? fmtDuration(log.ttftMs) : '—'}</DetailCell>
      {log.aliasUsed && <DetailCell label="命中别名" mono full>{log.aliasUsed}</DetailCell>}
      <DetailCell label="错误分类" mono full>{log.errorType || '—'}{log.errorCode ? ` / ${log.errorCode}` : ''}</DetailCell>
    </div></div>
    <div className="detail-section"><div className="detail-section-title">客户端来源 · 是谁发起了请求</div><div className="detail-grid">
      <DetailCell label="客户端软件">{log.clientName || '未知（旧日志未记录）'}</DetailCell>
      <DetailCell label="客户端版本" mono>{log.clientVersion || '—'}</DetailCell>
      <DetailCell label="来源 IP">{log.clientIp || '—'}</DetailCell>
      <DetailCell label="入口类型">{log.surface === 'provider' ? '服务商专属接口' : '统一网关接口'}</DetailCell>
      <DetailCell label="User-Agent" mono full>{log.userAgent || '—'}</DetailCell>
      <div className="detail-cell full"><div className="detail-label">请求头识别信息（已过滤认证类敏感头）</div>
        {log.clientMeta && Object.keys(log.clientMeta).length > 0 ? <div className="client-meta-list">{(Object.entries(log.clientMeta) as Array<[string, any]>).map(([key, value]) => <div className="client-meta-row" key={key}><code>{key}</code><span>{String(value)}</span></div>)}</div> : <div className="detail-value muted">这条请求没有携带额外的扩展识别头（x-*）或链路追踪头（trace）。</div>}
      </div>
    </div></div>
    <div className="detail-section"><div className="detail-section-title">用量与估算成本</div>
      <div className="detail-cell"><div className="cost-hero"><span className="cost-hero-value" style={{ color: log.costUsd !== null ? 'var(--amber)' : 'var(--faint)' }}>{log.costUsd !== null ? fmtCost(log.costUsd, 6) : '未估算'}</span><span className="cost-hero-unit">{pricing.label}</span></div>
        {total > 0 ? <div className="token-bar">{uncached > 0 && <div className="token-seg input" style={{ width: `${(uncached / total) * 100}%` }} />}{cacheRead + cacheWrite > 0 && <div className="token-seg cache" style={{ width: `${((cacheRead + cacheWrite) / total) * 100}%` }} />}{output > 0 && <div className="token-seg output" style={{ width: `${(output / total) * 100}%` }} />}</div> : <div className="notice info" style={{ marginBottom: 10 }}><span>i</span><span>上游没有返回令牌用量，因此成本保持为空，不按 0 处理。</span></div>}
      </div>
      <div className="detail-grid">
        <DetailCell label="输入令牌（含缓存）" mono>{log.inputTokens !== null ? `${fmtInt(log.inputTokens)} ${uncached > 0 ? `(未缓存 ${fmtInt(uncached)})` : ''}` : '—'}</DetailCell><DetailCell label="输出令牌" mono>{log.outputTokens !== null ? fmtInt(log.outputTokens) : '—'}</DetailCell>
        <DetailCell label="缓存读取令牌" mono>{log.cacheReadTokens !== null ? fmtInt(log.cacheReadTokens) : '—'}</DetailCell><DetailCell label="缓存写入令牌" mono>{log.cacheWriteTokens !== null ? fmtInt(log.cacheWriteTokens) : '—'}</DetailCell>
        <DetailCell label="推理令牌（输出子集）" mono>{log.reasoningTokens !== null ? fmtInt(log.reasoningTokens) : '—'}</DetailCell><DetailCell label="总令牌" mono>{log.totalTokens !== null ? fmtInt(log.totalTokens) : '—'}</DetailCell>
      </div>
      <div className="detail-section-title" style={{ borderTop: '1px solid rgba(148,163,184,.075)' }}>成本拆分 · 美元（USD）· {pricing.label}</div>
      <div className="detail-grid">
        <DetailCell label="输入（未缓存）" mono>{log.inputCostUsd !== null ? fmtCost(log.inputCostUsd, 6) : '—'}</DetailCell><DetailCell label="输出" mono>{log.outputCostUsd !== null ? fmtCost(log.outputCostUsd, 6) : '—'}</DetailCell>
        <DetailCell label="缓存读取" mono>{log.cacheReadCostUsd !== null ? fmtCost(log.cacheReadCostUsd, 6) : '—'}</DetailCell><DetailCell label="缓存写入" mono>{log.cacheWriteCostUsd !== null ? fmtCost(log.cacheWriteCostUsd, 6) : '—'}</DetailCell>
      </div>
    </div>
    <div className="detail-section"><div className="detail-section-title">上游尝试 · {log.attemptsCount} 次</div>
      {log.attempts?.length ? <div className="attempt-list">{log.attempts.map((a: any, i: number) => <div key={i} className={`attempt ${a.ok ? 'ok' : 'fail'}`}><div className="attempt-index">{i + 1}</div><div><div className="attempt-title">{a.providerName || a.providerId} <span className="muted" style={{ fontWeight: 400 }}>/ {a.model}</span></div><div className="attempt-sub">{UPSTREAM_PROTOCOLS[a.protocol] || a.protocol}{a.statusCode !== null ? ` · HTTP ${a.statusCode}` : ''}{a.errorType ? ` · ${a.errorType}` : ''}{a.errorCode ? ` (${a.errorCode})` : ''}{a.errorMessage && <><br />{a.errorMessage}</>}</div></div><div className="attempt-meta">{a.ok ? '成功' : '失败'}<br />{fmtDuration(a.latencyMs)}</div></div>)}</div> : <div className="empty-state"><div className="empty-icon">○</div><strong>没有上游尝试记录</strong><p>请求在网关校验或模型路由阶段就被拒绝，没有发往任何上游。</p></div>}
    </div>
  </>;
}
const EMPTY = { provider: '', model: '', status: '', protocol: '', outcome: '' };
export function LogsPage({ tick }: { tick: number }) {
  const [draft, setDraft] = useState({ ...EMPTY });
  const [filters, setFilters] = useState({ ...EMPTY });
  const [limit, setLimit] = useState(25);
  const [offset, setOffset] = useState(0);
  const [providers, setProviders] = useState<any[]>([]);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<any>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [live, setLive] = useState(false);
  const [autoTick, setAutoTick] = useState(0);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const hasLoadedRef = useRef(false);
  useEffect(() => { api('/admin/api/providers').then((d) => setProviders(d.providers)).catch(() => {}); }, [tick]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | null = null;
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    for (const [k, v] of Object.entries(filters)) if (v !== '') params.set(k, v);
    if (!hasLoadedRef.current) setLoading(true);
    setError('');
    api(`/admin/api/logs?${params}`, { signal: controller.signal }).then((d) => {
      if (controller.signal.aborted) return;
      hasLoadedRef.current = true;
      setData(d); setLoading(false); setError(''); setLastUpdated(Date.now());
      // Realtime mode: only a successful load arms the next poll, exactly one
      // second later. No overlap, and turning it off cancels the pending timer.
      if (live) timer = window.setTimeout(() => setAutoTick((v) => v + 1), 1000);
    }).catch((e) => {
      if (e.name !== 'AbortError' && e.status !== 401) {
        setError(e.message); setLoading(false);
        if (live) setLive(false);
      }
    });
    return () => { controller.abort(); if (timer) window.clearTimeout(timer); };
  }, [filters, limit, offset, tick, live, autoTick]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDetail(null); };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, []);
  async function openLog(id: number) {
    setDetail({ loading: true, id }); setDetailLoading(true);
    try { const log = await api(`/admin/api/logs/${id}`); setDetail(log); } catch (e) { setDetail({ error: (e as Error).message }); } finally { setDetailLoading(false); }
  }
  function submit(event: FormEvent) { event.preventDefault(); setOffset(0); setFilters({ ...draft }); }
  function reset() { setDraft({ ...EMPTY }); setFilters({ ...EMPTY }); setOffset(0); }
  const filtered = Object.values(filters).some(Boolean);
  const total = data?.total || 0;
  return (
    <>
      <div className="page-head"><div><div className="lead">每一次推理请求的账本：时间、协议、路由、状态、延迟、首字时间、令牌用量与估算成本。默认不保存提示词、补全内容、请求体或上游密钥；点击任意一行查看完整明细与降级链路。</div></div></div>
      <form className="card" style={{ padding: '16px 18px' }} onSubmit={submit}><div className="filters">
        <div className="filter-field"><label>服务商</label><SelectField value={draft.provider} onChange={(v) => setDraft({ ...draft, provider: v })} options={[{ value: '', label: '全部服务商' }, ...providers.map((p) => ({ value: p.id, label: p.name || p.id }))]} style={{ minWidth: 150 }} /></div>
        <div className="filter-field"><label>模型（模糊匹配）</label><input className="input" style={{ width: 185 }} value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} placeholder="如 claude / deepseek…" /></div>
        <div className="filter-field"><label>状态码</label><SelectField value={draft.status} onChange={(v) => setDraft({ ...draft, status: v })} placeholder="全部状态" options={[200, 400, 401, 403, 404, 413, 422, 429, 500, 502, 503, 504, 529].map((n) => ({ value: String(n), label: `HTTP ${n}` }))} style={{ minWidth: 118 }} /></div>
        <div className="filter-field"><label>客户端协议</label><SelectField value={draft.protocol} onChange={(v) => setDraft({ ...draft, protocol: v })} placeholder="全部协议" options={Object.entries(CLIENT_PROTOCOLS).map(([k, v]) => ({ value: k, label: v.label }))} style={{ minWidth: 150 }} /></div>
        <div className="filter-field"><label>结果</label><SelectField value={draft.outcome} onChange={(v) => setDraft({ ...draft, outcome: v })} placeholder="全部结果" options={[{ value: 'success', label: '成功' }, { value: 'error', label: '错误' }, { value: 'client_disconnected', label: '客户端断开' }]} style={{ minWidth: 120 }} /></div>
        <div className="filter-field"><label>每页</label><SelectField value={String(limit)} onChange={(v) => { setLimit(Number(v)); setOffset(0); }} options={[25, 50, 100].map((n) => ({ value: String(n), label: `${n} 条` }))} style={{ minWidth: 82 }} /></div>
        <div className="filter-field"><label>&nbsp;</label><div style={{ display: 'flex', gap: 7 }}><button type="submit" className="btn btn-primary btn-sm" style={{ height: 36, padding: '0 15px' }}>应用筛选</button><button type="button" className="btn btn-sm" style={{ height: 36 }} onClick={reset}>重置</button></div></div>
      </div></form>
      <section className="card section-gap" style={{ padding: '18px 18px 16px' }}>
        <div className="card-header" style={{ marginBottom: 10 }}>
          <div><div className="card-title">请求记录 <span className="badge">{loading ? '…' : `${fmtInt(total)} 条`}</span></div><div className="card-sub">客户端软件来自请求头 UA / x-* 识别；延迟包含上游耗时与流式传输。</div></div>
          <div className="logs-live-controls">
            {lastUpdated && <span className="logs-updated">最后更新 {new Date(lastUpdated).toLocaleTimeString('zh-CN', { hour12: false })}</span>}
            {live && <span className="live-indicator"><span className="live-dot" />实时刷新中 · 加载成功后等待 1 秒再拉取</span>}
            <button type="button" className={`btn btn-sm live-toggle${live ? ' active' : ''}`} aria-pressed={live} onClick={() => setLive((v) => !v)}><span className={`live-dot${live ? ' on' : ''}`} />{live ? '停止实时显示' : '实时显示'}</button>
          </div>
        </div>
        {error ? <div className="notice danger"><span>!</span><span>{error}</span></div> : loading ? <div>{Array.from({ length: 7 }, (_, i) => <div key={i} className="skeleton skeleton-line" style={{ height: i === 0 ? 20 : 11 }} />)}</div>
          : !data?.items?.length ? <div className="empty-state"><div className="empty-icon">≡</div><strong>{total === 0 && !filtered ? '还没有请求日志' : '没有匹配当前筛选条件的日志'}</strong><p>{total === 0 ? '把客户端的接口基址（Base URL）指向本网关并发起第一次调用，日志会立即出现在这里。' : '尝试放宽服务商、模型、状态码或协议筛选。'}</p></div>
            : <>
              <div className="logs-summary-line"><span>显示第 <strong className="muted">{fmtInt(offset + 1)}–{fmtInt(Math.min(total, offset + limit))}</strong> 条，共 <strong className="muted">{fmtInt(total)}</strong> 条</span>{filtered && <span className="badge info">筛选中</span>}<span style={{ marginLeft: 'auto' }}>点击任一行展开详情</span></div>
              <div className="table-wrap"><table className="data-table"><thead><tr><th>时间 / 请求 ID</th><th>入口协议</th><th>客户端软件 / 来源</th><th>请求模型 → 实际模型</th><th>服务商 / 上游协议</th><th>状态</th><th>延迟</th><th className="num">令牌 输入 / 输出</th><th className="num">估算成本</th><th /></tr></thead><tbody>
                {data.items.map((log: any) => {
                  const proto = CLIENT_PROTOCOLS[log.clientProtocol] || { short: log.clientProtocol, cls: '' };
                  const tokensAvailable = log.inputTokens !== null || log.outputTokens !== null;
                  const cacheParts = [log.cacheReadTokens ? `缓存读 ${fmtTokens(log.cacheReadTokens)}` : '', log.cacheWriteTokens ? `缓存写 ${fmtTokens(log.cacheWriteTokens)}` : '', log.reasoningTokens ? `推理 ${fmtTokens(log.reasoningTokens)}` : ''].filter(Boolean);
                  return <tr key={log.id} className="clickable" tabIndex={0} onClick={() => void openLog(log.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void openLog(log.id); } }}>
                    <td><span className="cell-main mono" style={{ fontSize: 11 }}>{fmtShortTime(log.ts)}</span><span className="cell-sub" title={log.requestId}>{log.requestId.slice(-10)}</span></td>
                    <td><span className={`proto-badge ${proto.cls}`}>{proto.short}</span></td>
                    <td><div className="client-identity-cell"><span className={`client-name${!log.clientName || log.clientName === '未知客户端' ? ' unknown' : ''}`}>{log.clientName || '未记录'}</span><span className="cell-sub" title={log.userAgent || ''}>{log.clientVersion ? `版本 ${log.clientVersion} · ` : ''}{log.clientIp || 'IP 未知'}</span></div></td>
                    <td><div className="model-cell"><span className="model-requested" title={log.requestedModel}>{log.requestedModel}</span>{log.resolvedModel && log.resolvedModel !== log.requestedModel && <span className="model-resolved">↳ {log.resolvedModel}</span>}</div></td>
                    <td><span className="cell-main">{log.providerName || <span className="muted">网关拒绝</span>}</span><span className="cell-sub">{log.upstreamProtocol ? UPSTREAM_PROTOCOLS[log.upstreamProtocol] || log.upstreamProtocol : '未到达上游'}{log.attemptsCount > 1 ? ` · ${log.attemptsCount} 次尝试` : ''}{log.aliasUsed ? ` · 别名 ${log.aliasUsed}` : ''}</span></td>
                    <td><StatusCell log={log} /></td><td><span className="cell-main mono">{fmtDuration(log.latencyMs)}</span><span className="cell-sub">{log.stream ? `首字 ${log.ttftMs !== null && log.ttftMs !== undefined ? fmtDuration(log.ttftMs) : '—'}` : '非流式'}</span></td>
                    <td className="num">{tokensAvailable ? <><span className="cell-main mono">{log.inputTokens !== null ? fmtInt(log.inputTokens) : '—'} <span className="muted">/</span> {log.outputTokens !== null ? fmtInt(log.outputTokens) : '—'}</span><span className="cell-sub">{cacheParts.length ? cacheParts.join(' · ') : '输入 / 输出'}</span></> : <span className="muted">—</span>}</td>
                    <td className="num"><span className={`cost-cell${log.costUsd === null ? ' unknown' : ''}`}>{log.costUsd !== null ? fmtCost(log.costUsd, 6) : '—'}</span><span className="cell-sub">{log.costUsd === null && tokensAvailable ? '缺少定价' : log.costUsd === null ? '无用量' : log.pricingStatus === 'free' ? '免费模型' : log.pricingStatus === 'upstream_reported' ? '上游报告' : '估算'}</span></td><td style={{ textAlign: 'right' }}><span className="muted">›</span></td>
                  </tr>;
                })}
              </tbody></table></div>
              <div className="pagination"><span>SQLite 预写日志 · 仅记录元数据与计量，不保存消息内容</span><div className="pagination-controls"><button className="btn btn-sm" disabled={offset <= 0} onClick={() => setOffset(Math.max(0, offset - limit))}>← 上一页</button><span className="page-indicator">{Math.floor(offset / limit) + 1} / {Math.max(1, Math.ceil(total / limit))}</span><button className="btn btn-sm" disabled={offset + limit >= total} onClick={() => setOffset(offset + limit)}>下一页 →</button></div></div>
            </>}
      </section>
      {createPortal(<div className={`overlay drawer-overlay${detail ? ' show-drawer' : ''}`} hidden={!detail} onClick={(e) => { if (e.target === e.currentTarget) setDetail(null); }}>
        <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="drawerTitle">
          <div className="drawer-head"><div><div className="eyebrow">个人控制室 · 请求详情</div><h2 id="drawerTitle">请求详情</h2></div><button className="icon-btn" aria-label="关闭详情" onClick={() => setDetail(null)}>✕</button></div>
          <div className="drawer-body">{detailLoading ? <div className="card">{Array.from({ length: 6 }, (_, i) => <div key={i} className="skeleton skeleton-line" />)}</div> : detail?.error ? <div className="notice danger"><span>!</span><span>{detail.error}</span></div> : detail ? <LogDetail log={detail} /> : null}</div>
        </aside>
      </div>, document.body)}
    </>
  );
}
