import { fmtCost, fmtDateTime, fmtDuration, fmtInt, fmtMoney, fmtTokens, relativeTime } from '../utils';

const STATUS_TEXT: Record<string, string> = {
  ok: '正常', active: '生效中', trialing: '试用中', warning: '警告', warn: '警告', depleted: '已用尽', exhausted: '已用尽',
  rate_limited: '触发限流', rate_limit: '触发限流', exceeded: '已超限', unlimited: '不限量', incomplete: '待完成', past_due: '已逾期', canceled: '已取消',
};
function statusText(status: any): string { const raw = String(status ?? ''); return STATUS_TEXT[raw.toLowerCase()] || raw; }
function fmtQuotaValue(n: any, unit: string): string {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  if (unit === 'percent') return `${Number(v.toFixed(2))}%`;
  if (unit === 'usd') return fmtMoney(v, 'USD');
  if (unit === 'credits') return fmtInt(v);
  if (unit === 'requests') return `${fmtInt(v)} 次`;
  if (unit === 'tokens') return `${fmtTokens(v)} 个令牌`;
  return `${Number(v.toFixed(2))} ${unit || ''}`.trim();
}
function resetText(reset: any): string {
  if (!reset) return '';
  return `${relativeTime(Date.parse(reset))}重置`;
}
function QuotaWindowRow({ w }: { w: any }) {
  const percent = w.percent === null || w.percent === undefined ? null : Math.max(0, Math.min(100, Number(w.percent)));
  const hasBar = percent !== null && ((w.limit !== null && w.limit !== undefined) || w.unit === 'percent');
  const barClass = percent !== null && percent >= 90 ? 'danger' : percent !== null && percent >= 75 ? 'warn' : '';
  const badge = w.status && w.status !== 'ok' ? <span className={`badge ${/rate|limit|exceed/i.test(w.status) ? 'danger' : 'warn'}`}>{statusText(w.status)}</span> : null;
  let value: any;
  if (w.unlimited) value = <strong>∞ 不限量</strong>;
  else if (hasBar) value = <><strong>{fmtQuotaValue(w.used, w.unit === 'percent' ? 'percent' : w.unit)}</strong> / {w.unit === 'percent' ? '100%' : fmtQuotaValue(w.limit, w.unit)}</>;
  else if (w.used !== null && w.used !== undefined) value = <strong>{fmtQuotaValue(w.used, w.unit)}</strong>;
  else value = '—';
  const foot = w.unlimited ? '' : (hasBar && w.remaining !== null && w.remaining !== undefined
    ? `已用 ${Number((w.percent ?? 0).toFixed(1))}%${w.unit !== 'percent' ? ` · 剩余 ${fmtQuotaValue(w.remaining, w.unit)}` : ` · 剩余 ${Number(Number(w.remaining).toFixed(1))}%`}`
    : (w.unit === 'usd' && w.limit === null ? '累计花费（未设上限）' : (w.status && w.status !== 'ok' ? `状态：${statusText(w.status)}` : '')));
  return <div className="qw">
    <div className="qw-head"><span className="qw-label">{w.label} {badge}</span><span className="qw-value">{value}</span></div>
    {hasBar && !w.unlimited && <div className="progress" role="progressbar" aria-valuenow={percent ?? 0} aria-valuemin={0} aria-valuemax={100}><div className={`progress-bar ${barClass}`} style={{ width: `${percent}%` }} /></div>}
    <div className="qw-foot"><span>{foot}</span>{w.resetsAt && <span className="reset" data-tip={new Date(w.resetsAt).toLocaleString('zh-CN', { hour12: false })}>{resetText(w.resetsAt)}</span>}</div>
  </div>;
}

function CompactQuotaWindow({ w }: { w: any }) {
  const percent = w.percent === null || w.percent === undefined ? null : Math.max(0, Math.min(100, Number(w.percent)));
  const hasBar = percent !== null && ((w.limit !== null && w.limit !== undefined) || w.unit === 'percent');
  const barClass = percent !== null && percent >= 90 ? 'danger' : percent !== null && percent >= 75 ? 'warn' : '';
  let value = '—';
  if (w.unlimited) value = '∞ 不限量';
  else if (hasBar) value = w.unit === 'percent' ? `已用 ${fmtQuotaValue(w.used, 'percent')}` : `${fmtQuotaValue(w.used, w.unit)} / ${fmtQuotaValue(w.limit, w.unit)}`;
  else if (w.used !== null && w.used !== undefined) value = fmtQuotaValue(w.used, w.unit);
  let detail = `${w.label}: ${w.unlimited ? '不限量' : value}`;
  if (!w.unlimited && w.remaining !== null && w.remaining !== undefined) detail += ` · 剩余 ${fmtQuotaValue(w.remaining, w.unit)}`;
  if (w.resetsAt) detail += ` · ${resetText(w.resetsAt)}`;
  if (w.status && w.status !== 'ok') detail += ` · ${statusText(w.status)}`;
  return <div className="pqc-window" title={detail}>
    <div className="pqc-window-head"><span className="pqc-window-label">{w.label}</span><strong className="pqc-window-value">{value}</strong></div>
    {hasBar && !w.unlimited && <div className="progress pqc-progress" role="progressbar" aria-valuenow={percent ?? 0} aria-valuemin={0} aria-valuemax={100}><div className={`progress-bar ${barClass}`} style={{ width: `${percent}%` }} /></div>}
  </div>;
}

/** Ultra-compact quota summary for the provider card grid. Secondary detail stays in hover tooltips. */
function CompactProviderQuota({ card }: { card: any }) {
  if (!card) return <section className="provider-quota-compact" aria-label="额度加载中"><div className="pqc-head"><span className="badge">加载中…</span></div></section>;
  const data = card.data || null;
  const hasData = !!data && (data.balance || data.windows?.length || data.extras?.length || data.plan);
  let badge: any;
  if (card.status === 'ok' && card.stale) badge = <span className="badge warn dot">缓存快照</span>;
  else if (card.status === 'ok') badge = <span className="badge success dot">已同步</span>;
  else if (card.status === 'partial') badge = <span className="badge warn dot">部分可用</span>;
  else if (card.status === 'unsupported') badge = <span className="badge">暂无自动余额查询</span>;
  else if (card.status === 'unconfigured') badge = <span className="badge">未配置额度凭据</span>;
  else badge = <span className="badge danger dot">查询失败</span>;
  const plan = data?.plan && typeof data.plan === 'object' ? data.plan : null;
  const planName = typeof data?.plan === 'string' ? data.plan : plan?.name;
  const extrasText = (data?.extras || []).map((x: any) => {
    let text = '—';
    if (x.value !== undefined && x.value !== null) text = fmtQuotaValue(x.value, x.unit || data?.balance?.currency || 'USD');
    else if (x.used !== undefined && x.used !== null && x.limit !== undefined && x.limit !== null) text = `${fmtQuotaValue(x.used, x.unit || '')} / ${fmtQuotaValue(x.limit, x.unit || '')}`;
    else if (x.percent !== undefined && x.percent !== null) text = `${Number(Number(x.percent).toFixed(1))}%`;
    else if (x.text) text = String(x.text);
    return `${x.label} ${text}`;
  }).join(' · ');
  const detail = [
    card.source || card.adapter ? `数据来源：${card.source || card.adapter}` : '',
    card.fetchedAt ? `获取于 ${fmtDateTime(card.fetchedAt)} · 耗时 ${fmtDuration(card.durationMs)}` : '',
    data?.balance?.resetsAt ? `余额重置：${resetText(data.balance.resetsAt)}` : '',
    extrasText ? `余额分项：${extrasText}` : '',
    card.error || '',
  ].filter(Boolean).join('\n');
  return <section className="provider-quota-compact" aria-label={`${card.providerName || card.providerId} 余额与套餐额度`} title={detail || undefined}>
    <div className="pqc-head">
      <span title={card.error || undefined}>{badge}</span>
      {planName && <span className="pqc-plan">{planName}</span>}
      {plan?.status && <span className={`pqc-plan-state${/active|trialing|ok/i.test(plan.status) ? '' : ' warn'}`}>{statusText(plan.status)}</span>}
      {plan?.renewsAt && <span className="pqc-renew">续期 {new Date(plan.renewsAt).toLocaleDateString('zh-CN')}</span>}
    </div>
    {hasData && <div className="pqc-body">
      {data.balance && <div className="pqc-balance"><span className="pqc-balance-value">{fmtMoney(data.balance.total, data.balance.currency || 'USD')}</span><span className="pqc-balance-label">{data.balance.label || '余额'}</span></div>}
      {data.windows?.length > 0 && <div className="pqc-windows">{data.windows.map((w: any) => <CompactQuotaWindow key={w.id} w={w} />)}</div>}
    </div>}
  </section>;
}

/** Balance / subscription quota summary rendered inside each provider card. */
export function ProviderQuota({ card, onConfigure, showFooter = true, previewMode = false, compact = false }: { card: any; onConfigure?: () => void; showFooter?: boolean; previewMode?: boolean; compact?: boolean }) {
  if (compact) return <CompactProviderQuota card={card} />;
  const configureButton = onConfigure ? <button type="button" className="btn btn-sm provider-quota-configure" onClick={onConfigure}>配置查询</button> : null;
  const panelClass = `provider-quota-panel${compact ? ' compact' : ''}`;
  const title = compact ? '额度' : '余额与套餐额度';
  if (!card) return <div className={panelClass}><div className="provider-quota-head"><span className="provider-quota-title">{title}</span><div className="provider-quota-actions">{configureButton}<span className="badge">加载中…</span></div></div></div>;
  const data = card.data || null;
  const hasData = !!data && (data.balance || data.windows?.length || data.extras?.length || data.plan);
  let badge: any;
  if (card.status === 'ok' && card.stale) badge = <span className="badge warn dot">缓存快照</span>;
  else if (card.status === 'ok') badge = <span className="badge success dot">{previewMode ? '提取成功' : '已同步'}</span>;
  else if (card.status === 'partial') badge = <span className="badge warn dot">{previewMode ? '部分提取' : '部分可用'}</span>;
  else if (card.status === 'unsupported') badge = <span className="badge">暂无自动余额查询</span>;
  else if (card.status === 'unconfigured') badge = <span className="badge">未配置额度凭据</span>;
  else badge = <span className="badge danger dot">查询失败</span>;
  const plan = data?.plan && typeof data.plan === 'object' ? data.plan : null;
  const planName = typeof data?.plan === 'string' ? data.plan : plan?.name;
  const local = card.local || { requests: 0, tokens: 0, costUsd: 0 };
  return <section className={panelClass} aria-label={`${card.providerName || card.providerId} 余额与套餐额度`} title={compact && (card.source || card.adapter) ? `数据来源：${card.source || card.adapter}` : undefined}>
    <div className="provider-quota-head">
      <div className="provider-quota-heading"><span className="provider-quota-title">{title}</span>{compact ? <span title={card.error || undefined}>{badge}</span> : badge}{!compact && card.fetchedAt && <span className="provider-quota-time" title={fmtDateTime(card.fetchedAt)}>{relativeTime(Date.parse(card.fetchedAt))}更新</span>}</div>
      <div className="provider-quota-actions">{configureButton}{!compact && <span className="provider-quota-source" title={card.source || card.adapter || ''}>{card.source || card.adapter || ''}</span>}</div>
    </div>
    {hasData && <div className="quota-body provider-quota-body">
      {(planName || plan?.status || plan?.renewsAt) && <div className="quota-plan-row">{planName && <span className="quota-plan">{planName}</span>}{plan?.status && <span className={`badge ${/active|trialing|ok/i.test(plan.status) ? 'success' : 'warn'}`}>{statusText(plan.status)}</span>}{plan?.renewsAt && <span className="muted" style={{ fontSize: 10.5 }}>续期 {new Date(plan.renewsAt).toLocaleDateString('zh-CN')}</span>}</div>}
      {data.balance && <div className="quota-balance"><span className="quota-balance-value">{fmtMoney(data.balance.total, data.balance.currency || 'USD')}</span><span className="quota-balance-label">{data.balance.label || '余额'}</span></div>}
      {data.balance?.resetsAt && <div className="quota-balance-reset"><span className="reset">{resetText(data.balance.resetsAt)}</span></div>}
      {data.windows?.length > 0 && <div className="quota-windows">{data.windows.map((w: any) => <QuotaWindowRow key={w.id} w={w} />)}</div>}
      {data.extras?.length > 0 && <div className="quota-extras">{data.extras.map((x: any, i: number) => {
        let text = '—';
        if (x.value !== undefined && x.value !== null) text = fmtQuotaValue(x.value, x.unit || data.balance?.currency || 'USD');
        else if (x.used !== undefined && x.used !== null && x.limit !== undefined && x.limit !== null) text = `${fmtQuotaValue(x.used, x.unit || '')} / ${fmtQuotaValue(x.limit, x.unit || '')}`;
        else if (x.percent !== undefined && x.percent !== null) text = `${Number(Number(x.percent).toFixed(1))}%`;
        else if (x.text) text = String(x.text);
        return <span key={i} className="quota-extra">{x.label} <strong>{text}</strong></span>;
      })}</div>}
    </div>}
    {card.error && (!compact || card.status === 'error') && <div className={`provider-quota-error${card.status === 'error' && !hasData ? ' bad' : ''}${compact ? ' compact' : ''}`} title={compact ? card.error : undefined}>{compact ? card.error : <>{card.status === 'unsupported' ? 'i' : '!'} {card.error}</>}</div>}
    {showFooter && <div className="provider-quota-foot">
      <span title={`本网关近 24 小时：${fmtInt(local.requests)} 次请求 · ${fmtTokens(local.tokens)} 个令牌 · 估算 ${fmtCost(local.costUsd)}`}>{compact ? <>近 24h · {fmtInt(local.requests)} 次 · {fmtCost(local.costUsd)}</> : <>本网关近 24 小时：{fmtInt(local.requests)} 次请求 · {fmtTokens(local.tokens)} 个令牌 · 估算 {fmtCost(local.costUsd)}</>}</span>
      <span title={card.fetchedAt ? `获取于 ${fmtDateTime(card.fetchedAt)} · 耗时 ${fmtDuration(card.durationMs)}` : ''}>{card.experimental ? '实验性接口 · ' : ''}{card.fetchedAt ? relativeTime(Date.parse(card.fetchedAt)) : (compact ? '仅本地' : '仅本地统计')}</span>
    </div>}
  </section>;
}
