import type { ReactElement } from 'react';
import { fmtCost, fmtDateTime, fmtDuration, fmtInt, fmtMoney, fmtTokens, relativeTime } from '../utils';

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
const STATUS_TEXT: Record<string, string> = {
  ok: '正常', active: '生效中', trialing: '试用中', warning: '警告', warn: '警告',
  depleted: '已用尽', exhausted: '已用尽', rate_limited: '触发限流', rate_limit: '触发限流',
  exceeded: '已超限', unlimited: '不限量', incomplete: '待完成', past_due: '已逾期', canceled: '已取消',
};
function statusText(status: any): string {
  const raw = String(status ?? '');
  return STATUS_TEXT[raw.toLowerCase()] || raw;
}
function QuotaWindowRow({ w }: { w: any }) {
  const percent = w.percent === null || w.percent === undefined ? null : Math.max(0, Math.min(100, Number(w.percent)));
  const hasBar = percent !== null && ((w.limit !== null && w.limit !== undefined) || w.unit === 'percent');
  const barClass = percent !== null && percent >= 90 ? 'danger' : percent !== null && percent >= 75 ? 'warn' : '';
  const statusBadge = w.status && w.status !== 'ok' ? <span className={`badge ${/rate|limit|exceed/i.test(w.status) ? 'danger' : 'warn'}`}>{statusText(w.status)}</span> : null;
  let valueText: any = null;
  if (w.unlimited) valueText = <strong>∞ 不限量</strong>;
  else if (hasBar) {
    const used = fmtQuotaValue(w.used, w.unit === 'percent' ? 'percent' : w.unit);
    const lim = w.unit === 'percent' ? '100%' : fmtQuotaValue(w.limit, w.unit);
    valueText = <><strong>{used}</strong> / {lim}</>;
  } else if (w.used !== null && w.used !== undefined) valueText = <strong>{fmtQuotaValue(w.used, w.unit)}</strong>;
  const footLeft = w.unlimited ? '' : (hasBar && w.remaining !== null && w.remaining !== undefined
    ? `已用 ${Number((w.percent ?? 0).toFixed(1))}%${w.unit !== 'percent' ? ` · 剩余 ${fmtQuotaValue(w.remaining, w.unit)}` : ''}`
    : (w.unit === 'usd' && w.limit === null ? '累计花费（未设上限）' : (w.status && w.status !== 'ok' ? `状态：${statusText(w.status)}` : '')));
  return (
    <div className="qw">
      <div className="qw-head"><span className="qw-label">{w.label} {statusBadge}</span><span className="qw-value">{valueText}</span></div>
      {hasBar && !w.unlimited && <div className="progress" role="progressbar" aria-valuenow={percent ?? 0} aria-valuemin={0} aria-valuemax={100}><div className={`progress-bar ${barClass}`} style={{ width: `${percent}%` }} /></div>}
      <div className="qw-foot"><span>{footLeft}</span>{w.resetsAt && <span className="reset" data-tip={new Date(w.resetsAt).toLocaleString('zh-CN', { hour12: false })}>{resetText(w.resetsAt)}</span>}</div>
    </div>
  );
}
export function QuotaCard({ card }: { card: any }) {
  const data = card.data || null;
  const hasData = !!data && (data.balance || data.windows?.length || data.extras?.length);
  let stateBadge: ReactElement;
  if (card.status === 'ok' && card.stale) stateBadge = <span className="badge warn dot">缓存快照</span>;
  else if (card.status === 'ok') stateBadge = <span className="badge success dot">已同步</span>;
  else if (card.status === 'partial') stateBadge = <span className="badge warn dot">部分可用</span>;
  else if (card.status === 'unsupported') stateBadge = <span className="badge">不提供查询</span>;
  else if (card.status === 'unconfigured') stateBadge = <span className="badge">未配置额度凭据</span>;
  else stateBadge = <span className="badge danger dot">查询失败</span>;
  const initials = String(card.providerId || '?').replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || 'AI';
  const local = card.local || { requests: 0, tokens: 0, costUsd: 0 };
  const plan = data?.plan && typeof data.plan === 'object' ? data.plan : null;
  const planName = typeof data?.plan === 'string' ? data.plan : plan?.name;
  return (
    <article className="quota-card fade-up">
      <div className="quota-top">
        <div className="quota-icon">{initials}</div>
        <div className="quota-id"><div className="quota-name">{card.providerName || card.providerId}</div><div className="quota-kind">{card.providerId}{card.adapter ? ` · ${card.adapter}` : ''}</div></div>
        <div className="quota-state">{stateBadge}</div>
      </div>
      <div className="quota-body">
        {hasData ? (
          <>
            {(planName || plan?.status || plan?.renewsAt) && <div className="quota-plan-row">{planName && <span className="quota-plan">{planName}</span>}{plan?.status && <span className={`badge ${/active|trialing|ok/i.test(plan.status) ? 'success' : 'warn'}`}>{statusText(plan.status)}</span>}{plan?.renewsAt && <span className="muted" style={{ fontSize: 10.5 }}>续期 {new Date(plan.renewsAt).toLocaleDateString('zh-CN')}</span>}</div>}
            {data.balance && <div className="quota-balance"><span className="quota-balance-value">{fmtMoney(data.balance.total, data.balance.currency || 'USD')}</span><span className="quota-balance-label">{data.balance.label || '余额'}</span></div>}
            {data.balance?.resetsAt && <div className="quota-balance-reset"><span className="reset" data-tip={new Date(data.balance.resetsAt).toLocaleString('zh-CN', { hour12: false })}>{resetText(data.balance.resetsAt)}</span></div>}
            {data.windows?.length > 0 && <div className="quota-windows">{data.windows.map((w: any) => <QuotaWindowRow key={w.id} w={w} />)}</div>}
            {data.extras?.length > 0 && <div className="quota-extras">{data.extras.map((x: any, i: number) => {
              let text = '—';
              if (x.value !== undefined && x.value !== null) text = fmtQuotaValue(x.value, x.unit || data.balance?.currency || 'USD');
              else if (x.used !== undefined && x.used !== null && x.limit !== undefined && x.limit !== null) text = `${fmtQuotaValue(x.used, x.unit || '')} / ${fmtQuotaValue(x.limit, x.unit || '')}`;
              else if (x.percent !== undefined && x.percent !== null) text = `${Number(Number(x.percent).toFixed(1))}%`;
              return <span key={i} className="quota-extra">{x.label} <strong>{text}</strong></span>;
            })}</div>}
            {card.error && <div className="quota-note">! {card.error}</div>}
          </>
        ) : (
          <div className={`quota-empty ${card.status === 'error' ? 'bad' : card.status === 'unsupported' ? '' : 'warn'}`}><span>{card.status === 'error' ? '!' : card.status === 'unsupported' ? 'i' : '?'}</span><span>{card.error || '暂无额度数据'}</span></div>
        )}
      </div>
      <div className="quota-foot">
        <span className="quota-local" title="本网关近 24 小时记录的本地用量">近 24 小时 · {fmtInt(local.requests)} 次 · {fmtTokens(local.tokens)} 个令牌 · {fmtCost(local.costUsd)}</span>
        <span className="quota-src" data-tip={`${card.experimental ? '实验性 · ' : ''}${card.source || card.adapter || '本地统计'}${card.fetchedAt ? `<br>获取于 ${fmtDateTime(card.fetchedAt)} · ${fmtDuration(card.durationMs)}` : ''}`}>{card.fetchedAt ? relativeTime(Date.parse(card.fetchedAt)) : '本地'}</span>
      </div>
    </article>
  );
}
