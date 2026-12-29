import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { clone, isPlainObject } from '../utils';
import { ProviderQuota } from './ProviderQuota';
import { SelectField } from './SelectField';

type Mode = 'auto' | 'generic' | 'none';

interface ExtraDraft { label: string; path: string }
interface WindowDraft {
  label: string;
  path: string;
  limit: string;
  limitPath: string;
  unit: string;
  resetPath: string;
  period: string;
}

const SECRET_PLACEHOLDER = '__GATEWAY_SECRET_PRESERVED__';
const METHOD_OPTIONS = [
  { value: 'GET', label: 'GET' },
  { value: 'POST', label: 'POST' },
  { value: 'PUT', label: 'PUT' },
  { value: 'PATCH', label: 'PATCH' },
  { value: 'DELETE', label: 'DELETE' },
];
const AUTH_OPTIONS = [
  { value: 'bearer', label: 'Authorization: Bearer <凭据>' },
  { value: 'x-api-key', label: 'x-api-key 请求头' },
  { value: 'raw', label: 'Authorization: <凭据>（不加前缀）' },
  { value: 'header', label: '自定义请求头，例如 X-API-Key' },
  { value: 'query', label: 'URL 查询参数，例如 ?key=<凭据>' },
  { value: 'none', label: '无鉴权' },
];
const UNIT_OPTIONS = [
  { value: 'percent', label: '百分比（数值为已用 %，上限默认 100%）' },
  { value: 'credits', label: '点数 / Credits' },
  { value: 'requests', label: '请求次数' },
  { value: 'usd', label: '美元金额（USD）' },
  { value: 'tokens', label: '令牌数（tokens）' },
  { value: 'count', label: '普通计数' },
];
const PERIOD_OPTIONS = [
  { value: 'rolling', label: '5 小时滚动' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
  { value: 'daily', label: '今日' },
  { value: 'cycle', label: '当前计费周期' },
];
const PERIOD_SECONDS: Record<string, number> = { rolling: 18000, weekly: 604800, monthly: 2592000, daily: 86400 };
const PERIOD_KIND: Record<string, string> = { rolling: 'rolling', weekly: 'weekly', monthly: 'monthly', daily: 'daily', cycle: 'cycle' };

function initialMode(adapter: unknown): Mode {
  const value = String(adapter ?? '').trim().toLowerCase();
  if (value === 'generic' || value === 'custom' || value === 'generic-http') return 'generic';
  if (value === 'none' || value === 'disabled' || value === 'unsupported') return 'none';
  return 'auto';
}

function initialWindows(raw: unknown): WindowDraft[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isPlainObject).map((w: any) => {
    const kind = String(w.kind ?? 'cycle');
    return {
      label: String(w.label ?? ''),
      path: String(w.path ?? ''),
      limit: w.limit_path !== undefined ? '' : (w.limit !== undefined && w.limit !== null ? String(w.limit) : ''),
      limitPath: String(w.limit_path ?? ''),
      unit: String(w.unit ?? 'percent'),
      resetPath: String(w.reset_path ?? ''),
      period: PERIOD_OPTIONS.some((option) => option.value === kind) ? kind : 'cycle',
    };
  });
}

function initialExtras(raw: unknown): ExtraDraft[] {
  if (!isPlainObject(raw)) return [];
  return Object.entries(raw).map(([label, path]) => ({ label, path: String(path) }));
}

/**
 * Visual editor for one provider's read-only quota query. Writes only
 * overrides.quota (or removes it for automatic detection); it never changes
 * the provider's inference key, models or routing settings.
 */
export function QuotaConfigDialog({ initial, onClose, onSave }: { initial: any; onClose: () => void; onSave: (quota: any) => Promise<void> }) {
  const providerId = String(initial.id);
  const providerName = initial.name || providerId;
  const existing: any = isPlainObject(initial?.overrides?.quota) ? initial.overrides.quota : (isPlainObject(initial?.quota) ? initial.quota : {});
  const preservedBuiltin = typeof existing.adapter === 'string'
    && existing.adapter.trim() !== ''
    && !['auto', 'generic', 'custom', 'generic-http', 'none', 'disabled', 'unsupported'].includes(existing.adapter.trim().toLowerCase())
    ? clone(existing) : undefined;

  const [mode, setMode] = useState<Mode>(() => initialMode(existing.adapter));
  const [endpoint, setEndpoint] = useState(String(existing.endpoint ?? ''));
  const [method, setMethod] = useState(String(existing.method ?? 'GET').toUpperCase());
  const [bodyText, setBodyText] = useState(() => {
    if (existing.body === undefined || existing.body === null || existing.body === '') return '';
    return typeof existing.body === 'string' ? existing.body : JSON.stringify(existing.body, null, 2);
  });
  const [auth, setAuth] = useState(String(existing.auth ?? 'bearer'));
  const [authHeader, setAuthHeader] = useState(String(existing.auth_header ?? ''));
  const [authQuery, setAuthQuery] = useState(String(existing.auth_query ?? ''));
  const [authPrefix, setAuthPrefix] = useState(String(existing.auth_prefix ?? ''));
  const [apiKey, setApiKey] = useState(typeof existing.api_key === 'string' && existing.api_key !== SECRET_PLACEHOLDER ? existing.api_key : '');
  const [timeoutMs, setTimeoutMs] = useState(existing.timeout_ms !== undefined && existing.timeout_ms !== null ? String(existing.timeout_ms) : '');
  const [balancePath, setBalancePath] = useState(String(existing.balance?.path ?? ''));
  const [balanceLabel, setBalanceLabel] = useState(String(existing.balance?.label ?? '余额'));
  const [currency, setCurrency] = useState(String(existing.balance?.currency ?? existing.currency ?? 'USD'));
  const [currencyPath, setCurrencyPath] = useState(String(existing.balance?.currency_path ?? ''));
  const [scale, setScale] = useState(existing.scale !== undefined && existing.scale !== null ? String(existing.scale) : '');
  const [planPath, setPlanPath] = useState(String(existing.plan_path ?? ''));
  const [extras, setExtras] = useState<ExtraDraft[]>(() => initialExtras(existing.balance?.breakdown));
  const [windows, setWindows] = useState<WindowDraft[]>(() => initialWindows(existing.windows));
  const [preview, setPreview] = useState<any>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const hasSavedCredential = typeof existing.api_key === 'string' && existing.api_key.length > 0;
  const credentialPlaceholder = hasSavedCredential
    ? (existing.api_key === SECRET_PLACEHOLDER ? '已保存独立凭据（留空保持不变）' : '已保存；可直接修改')
    : '可留空，复用服务商 API Key / OAuth 令牌';
  const signature = useMemo(() => JSON.stringify({
    mode, endpoint, method, bodyText, auth, authHeader, authQuery, authPrefix, apiKey, timeoutMs,
    balancePath, balanceLabel, currency, currencyPath, scale, planPath, extras, windows,
  }), [mode, endpoint, method, bodyText, auth, authHeader, authQuery, authPrefix, apiKey, timeoutMs,
    balancePath, balanceLabel, currency, currencyPath, scale, planPath, extras, windows]);
  useEffect(() => { setPreview(null); setPreviewError(''); }, [signature]);

  function buildGenericQuota(): any {
    const url = endpoint.trim();
    if (!url) throw new Error('请填写余额查询地址（完整 URL）');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('查询地址格式不正确，应以 http:// 或 https:// 开头');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('查询地址只支持 http:// 或 https://');
    if (!METHOD_OPTIONS.some((option) => option.value === method)) throw new Error('请选择支持的请求方式');

    const quota: any = { adapter: 'generic', endpoint: url };
    if (method !== 'GET') quota.method = method;
    if (method !== 'GET' && method !== 'DELETE' && bodyText.trim()) {
      try {
        quota.body = JSON.parse(bodyText);
      } catch {
        throw new Error('请求体必须是合法的 JSON，例如 {"page": 1}');
      }
    }
    if (auth !== 'bearer') quota.auth = auth;
    if (auth === 'header') quota.auth_header = authHeader.trim() || 'X-API-Key';
    if (auth === 'query') quota.auth_query = authQuery.trim() || 'key';
    if (authPrefix.trim() && auth !== 'query' && auth !== 'raw' && auth !== 'none') quota.auth_prefix = authPrefix.trim();
    if (apiKey.trim()) quota.api_key = apiKey.trim();
    else if (hasSavedCredential) quota.api_key = existing.api_key;

    if (scale.trim()) {
      const value = Number(scale);
      if (!Number.isFinite(value) || value === 0) throw new Error('数值换算倍率必须是数字且不能为 0（例如 0.0001）');
      if (value !== 1) quota.scale = value;
    }
    if (timeoutMs.trim()) {
      const value = Number(timeoutMs);
      if (!Number.isFinite(value) || value <= 0) throw new Error('超时时间必须是大于 0 的毫秒数');
      quota.timeout_ms = Math.round(value);
    }

    const balanceRawPath = balancePath.trim();
    if (balanceRawPath) {
      const breakdown: Record<string, string> = {};
      for (const [index, row] of extras.entries()) {
        if (!row.label.trim() && !row.path.trim()) continue;
        if (!row.label.trim() || !row.path.trim()) throw new Error(`第 ${index + 1} 个余额分项需要同时填写显示名称和 JSON 路径`);
        breakdown[row.label.trim()] = row.path.trim();
      }
      quota.balance = {
        path: balanceRawPath,
        label: balanceLabel.trim() || '余额',
        currency: currency.trim() || 'USD',
        ...(currencyPath.trim() ? { currency_path: currencyPath.trim() } : {}),
        ...(Object.keys(breakdown).length ? { breakdown } : {}),
      };
    } else if (extras.some((row) => row.label.trim() || row.path.trim())) {
      throw new Error('余额分项依赖余额主字段；请先填写余额 JSON 路径');
    }
    if (planPath.trim()) quota.plan_path = planPath.trim();

    const builtWindows: any[] = [];
    windows.forEach((row, index) => {
      if (!row.label.trim() && !row.path.trim() && !row.limit.trim() && !row.limitPath.trim() && !row.resetPath.trim()) return;
      if (!row.path.trim()) throw new Error(`第 ${index + 1} 个额度窗口缺少数值 JSON 路径`);
      const window: any = {
        id: `window_${index + 1}`,
        label: row.label.trim() || `额度窗口 ${index + 1}`,
        path: row.path.trim(),
        kind: PERIOD_KIND[row.period] || 'cycle',
        unit: row.unit,
      };
      if (PERIOD_SECONDS[row.period]) window.duration_seconds = PERIOD_SECONDS[row.period];
      if (row.limitPath.trim()) window.limit_path = row.limitPath.trim();
      else if (row.limit.trim()) {
        const value = Number(row.limit);
        if (!Number.isFinite(value)) throw new Error(`第 ${index + 1} 个额度窗口的固定上限必须是数字`);
        window.limit = value;
      }
      if (row.resetPath.trim()) window.reset_path = row.resetPath.trim();
      builtWindows.push(window);
    });
    if (builtWindows.length) quota.windows = builtWindows;
    if (!quota.balance && builtWindows.length === 0) {
      throw new Error('请至少填写一个余额 JSON 路径，或添加一个额度窗口');
    }
    return quota;
  }

  function buildQuota(): any {
    if (mode === 'auto') return preservedBuiltin ? clone(preservedBuiltin) : undefined;
    if (mode === 'none') return { adapter: 'none' };
    return buildGenericQuota();
  }

  async function testQuery() {
    if (previewBusy || saving) return;
    setPreviewError('');
    let draft: any;
    try {
      draft = mode === 'auto'
        ? (preservedBuiltin ? clone(preservedBuiltin) : { adapter: 'auto' })
        : mode === 'none' ? { adapter: 'none' } : buildGenericQuota();
    } catch (e) {
      setPreview(null);
      setPreviewError((e as Error).message);
      return;
    }
    setPreviewBusy(true);
    try {
      const result = await api('/admin/api/quota/preview', { method: 'POST', body: { providerId, quota: draft } });
      setPreview(result);
    } catch (e) {
      setPreview(null);
      setPreviewError((e as Error).message);
    } finally {
      setPreviewBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving || previewBusy) return;
    setError('');
    let quota: any;
    try {
      quota = buildQuota();
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    setSaving(true);
    try {
      await onSave(quota);
    } catch (e) {
      setError(`保存失败：${(e as Error).message}`);
      setSaving(false);
    }
  }

  const previewCard = preview ? {
    ...preview,
    providerId,
    providerName,
    fetchedAt: null,
    durationMs: preview.durationMs ?? 0,
    local: { window: '24h', requests: 0, tokens: 0, costUsd: 0, pricedRequests: 0 },
  } : null;

  const dialog = (
    <div className="overlay provider-overlay show-provider" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving && !previewBusy) onClose(); }}>
      <section className="provider-dialog quota-dialog" role="dialog" aria-modal="true" aria-labelledby="quotaDialogTitle">
        <div className="provider-dialog-head">
          <div>
            <div className="eyebrow">余额与套餐查询</div>
            <h2 id="quotaDialogTitle">配置 {providerName} 的额度查询</h2>
            <div className="card-sub">只影响余额 / 套餐面板，不会改动推理密钥、模型和路由。保存后立即热加载，无需重启。</div>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={saving || previewBusy} onClick={onClose}>✕</button>
        </div>
        <div className="provider-dialog-body">
          <form className="provider-form quota-form" onSubmit={save} noValidate>
            <div className="quota-mode-grid" role="radiogroup" aria-label="额度查询方式">
              <label className={`quota-mode-option${mode === 'auto' ? ' selected' : ''}`}>
                <input type="radio" name="quotaMode" checked={mode === 'auto'} disabled={saving || previewBusy} onChange={() => setMode('auto')} />
                <span><strong>自动（内置预设）</strong><small>优先使用网关内置适配器：DeepSeek、OpenRouter、StepFun、Novita、ModelScope、OpenCode、Command Code 等；没有内置适配器时会提示不支持。</small></span>
              </label>
              <label className={`quota-mode-option${mode === 'generic' ? ' selected' : ''}`}>
                <input type="radio" name="quotaMode" checked={mode === 'generic'} disabled={saving || previewBusy} onChange={() => setMode('generic')} />
                <span><strong>自定义 JSON 接口</strong><small>适用于任何返回 JSON 的小型服务商或中转站：自己填写地址、请求方式、认证方式，以及余额在 JSON 中的层级。</small></span>
              </label>
              <label className={`quota-mode-option${mode === 'none' ? ' selected' : ''}`}>
                <input type="radio" name="quotaMode" checked={mode === 'none'} disabled={saving || previewBusy} onChange={() => setMode('none')} />
                <span><strong>关闭查询</strong><small>不再向上游请求余额或套餐信息，面板仍显示本网关近 24 小时本地用量。</small></span>
              </label>
            </div>

            {mode === 'generic' && <>
              <section className="quota-form-section">
                <h3>1. 请求地址与方式</h3>
                <div className="form-field"><label htmlFor="quotaEndpoint">查询地址（完整 URL）</label><input id="quotaEndpoint" className="input" value={endpoint} disabled={saving || previewBusy} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://api.example.com/user/balance" spellCheck={false} autoComplete="off" /><div className="form-help">填写服务商返回 JSON 的完整只读地址，可以包含查询参数。例如 <code>https://api.deepseek.com/user/balance</code>。</div></div>
                <div className="form-grid quota-request-grid">
                  <div className="form-field"><label htmlFor="quotaMethod">请求方式</label><SelectField id="quotaMethod" value={method} disabled={saving || previewBusy} onChange={setMethod} options={METHOD_OPTIONS} /></div>
                  <div className="form-field"><label htmlFor="quotaAuth">凭据发送方式</label><SelectField id="quotaAuth" value={auth} disabled={saving || previewBusy} onChange={setAuth} options={AUTH_OPTIONS} /></div>
                  {(auth === 'header' || auth === 'query') && <div className="form-field">
                    <label htmlFor={auth === 'header' ? 'quotaAuthHeader' : 'quotaAuthQuery'}>{auth === 'header' ? '请求头名称' : '查询参数名称'}</label>
                    {auth === 'header'
                      ? <input id="quotaAuthHeader" className="input" value={authHeader} disabled={saving || previewBusy} onChange={(e) => setAuthHeader(e.target.value)} placeholder="X-API-Key" spellCheck={false} />
                      : <input id="quotaAuthQuery" className="input" value={authQuery} disabled={saving || previewBusy} onChange={(e) => setAuthQuery(e.target.value)} placeholder="key" spellCheck={false} />}
                  </div>}
                  {(auth === 'bearer' || auth === 'x-api-key' || auth === 'header') && <div className="form-field">
                    <label htmlFor="quotaAuthPrefix">认证前缀（可选）</label>
                    <input id="quotaAuthPrefix" className="input" value={authPrefix} disabled={saving || previewBusy} onChange={(e) => setAuthPrefix(e.target.value)} placeholder={auth === 'bearer' ? '默认 Bearer' : '默认不加前缀'} spellCheck={false} />
                  </div>}
                </div>
                {auth !== 'none' && <div className="form-field"><label htmlFor="quotaApiKey">独立查询凭据（可选）</label><div className="secret-input-wrap"><input id="quotaApiKey" className="input" type="password" autoComplete="new-password" value={apiKey} disabled={saving || previewBusy} onChange={(e) => setApiKey(e.target.value)} placeholder={credentialPlaceholder} /><button type="button" className="icon-btn" onClick={() => { const el = document.getElementById('quotaApiKey') as HTMLInputElement | null; if (el) el.type = el.type === 'password' ? 'text' : 'password'; }}>◉</button></div><div className="form-help">只用于余额查询。留空时复用该服务商已保存的 API Key 或 OAuth 令牌；需要单独的管理 Key（例如组织费用接口）时填在这里。凭据只保存在本机配置，界面回显时会脱敏。</div></div>}
                {(method !== 'GET' && method !== 'DELETE') && <div className="form-field"><label htmlFor="quotaBody">请求体（JSON，可选）</label><textarea id="quotaBody" className="input" value={bodyText} disabled={saving || previewBusy} onChange={(e) => setBodyText(e.target.value)} placeholder={'{"page": 1}'} spellCheck={false} rows={3} /><div className="form-help">POST / PUT 等请求会以 <code>application/json</code> 发送这里的 JSON；留空则不发送请求体。</div></div>}
              </section>

              <section className="quota-form-section">
                <h3>2. 从 JSON 中提取余额</h3>
                <div className="form-grid quota-extract-grid">
                  <div className="form-field quota-span-2"><label htmlFor="quotaBalancePath">余额 JSON 路径 <span className="req">*</span></label><input id="quotaBalancePath" className="input" value={balancePath} disabled={saving || previewBusy} onChange={(e) => setBalancePath(e.target.value)} placeholder="例如 data.balance 或 balance_infos[0].total_available" spellCheck={false} autoComplete="off" /><div className="form-help">用点号逐层选择 Key，用 <code>[数字]</code> 选择数组元素。数字字符串也能识别；需要除以 10000 等单位换算时填下面的「数值换算倍率」。</div></div>
                  <div className="form-field"><label htmlFor="quotaBalanceLabel">显示名称</label><input id="quotaBalanceLabel" className="input" value={balanceLabel} disabled={saving || previewBusy} onChange={(e) => setBalanceLabel(e.target.value)} placeholder="余额" /></div>
                  <div className="form-field"><label htmlFor="quotaCurrency">币种 / 单位</label><input id="quotaCurrency" className="input" list="quotaCurrencyOptions" value={currency} disabled={saving || previewBusy} onChange={(e) => setCurrency(e.target.value)} placeholder="USD" spellCheck={false} /><datalist id="quotaCurrencyOptions"><option value="USD" /><option value="CNY" /><option value="EUR" /><option value="HKD" /><option value="JPY" /><option value="Credits" /><option value="魔粒" /><option value="Magicubes" /></datalist></div>
                  <div className="form-field"><label htmlFor="quotaCurrencyPath">币种字段路径（可选）</label><input id="quotaCurrencyPath" className="input" value={currencyPath} disabled={saving || previewBusy} onChange={(e) => setCurrencyPath(e.target.value)} placeholder="例如 data.currency" spellCheck={false} /><div className="form-help">填写后优先读取响应里的币种；留空使用左侧固定值。</div></div>
                  <div className="form-field"><label htmlFor="quotaPlanPath">套餐名称路径（可选）</label><input id="quotaPlanPath" className="input" value={planPath} disabled={saving || previewBusy} onChange={(e) => setPlanPath(e.target.value)} placeholder="例如 data.plan.name" spellCheck={false} /></div>
                  <div className="form-field"><label htmlFor="quotaScale">数值换算倍率（可选）</label><input id="quotaScale" className="input" type="number" step="any" value={scale} disabled={saving || previewBusy} onChange={(e) => setScale(e.target.value)} placeholder="1" /><div className="form-help">显示值 = 原始值 × 倍率。例如单位是 0.0001 美元时填 <code>0.0001</code>。</div></div>
                  <div className="form-field"><label htmlFor="quotaTimeout">请求超时（毫秒，可选）</label><input id="quotaTimeout" className="input" type="number" min={1000} step={500} value={timeoutMs} disabled={saving || previewBusy} onChange={(e) => setTimeoutMs(e.target.value)} placeholder="15000" /></div>
                </div>
                <div className="quota-subhead"><span>余额分项（可选）</span><button type="button" className="btn btn-sm" disabled={saving || previewBusy} onClick={() => setExtras((rows) => [...rows, { label: '', path: '' }])}>+ 添加分项</button></div>
                {extras.map((row, index) => <div className="quota-key-row" key={index}>
                  <input className="input" aria-label={`余额分项 ${index + 1} 名称`} value={row.label} disabled={saving || previewBusy} onChange={(e) => setExtras((rows) => rows.map((item, i) => i === index ? { ...item, label: e.target.value } : item))} placeholder="例如 现金余额" />
                  <input className="input" aria-label={`余额分项 ${index + 1} 路径`} value={row.path} disabled={saving || previewBusy} onChange={(e) => setExtras((rows) => rows.map((item, i) => i === index ? { ...item, path: e.target.value } : item))} placeholder="例如 data.cash_balance" spellCheck={false} />
                  <button type="button" className="btn btn-sm btn-danger-soft" disabled={saving || previewBusy} onClick={() => setExtras((rows) => rows.filter((_, i) => i !== index))}>移除</button>
                </div>)}
                {extras.length === 0 && <div className="form-help">可选：把充值余额、赠送余额、冻结金额等分项也显示在卡片里。每行需要同时填写名称和 JSON 路径。</div>}
              </section>

              <section className="quota-form-section">
                <div className="quota-subhead"><span><strong>3. 套餐 / 订阅窗口（可选）</strong> · 适合 5 小时、每周、每月限额</span><button type="button" className="btn btn-sm" disabled={saving || previewBusy} onClick={() => setWindows((rows) => [...rows, { label: '', path: '', limit: '', limitPath: '', unit: 'percent', resetPath: '', period: 'cycle' }])}>+ 添加窗口</button></div>
                {windows.length === 0 && <div className="form-help">按量余额服务商不需要填写。如果接口返回的是套餐窗口（例如已用 35% 或已用 12 / 100 次），在这里添加：数值路径填「已用」的字段；可再填固定上限或上限路径、重置时间路径和周期。</div>}
                {windows.map((row, index) => <div className="quota-window-card" key={index}>
                  <div className="quota-window-head"><strong>窗口 {index + 1}</strong><button type="button" className="btn btn-sm btn-danger-soft" disabled={saving || previewBusy} onClick={() => setWindows((rows) => rows.filter((_, i) => i !== index))}>移除</button></div>
                  <div className="form-grid quota-window-grid">
                    <div className="form-field"><label htmlFor={`quotaWindowLabel${index}`}>显示名称</label><input id={`quotaWindowLabel${index}`} aria-label={`窗口 ${index + 1} 显示名称`} className="input" value={row.label} disabled={saving || previewBusy} onChange={(e) => setWindows((rows) => rows.map((item, i) => i === index ? { ...item, label: e.target.value } : item))} placeholder="例如 5 小时窗口" /></div>
                    <div className="form-field"><label htmlFor={`quotaWindowPeriod${index}`}>周期</label><SelectField id={`quotaWindowPeriod${index}`} value={row.period} disabled={saving || previewBusy} onChange={(value) => setWindows((rows) => rows.map((item, i) => i === index ? { ...item, period: value } : item))} options={PERIOD_OPTIONS} /></div>
                    <div className="form-field quota-span-2"><label htmlFor={`quotaWindowPath${index}`}>已用数值的 JSON 路径 <span className="req">*</span></label><input id={`quotaWindowPath${index}`} aria-label={`窗口 ${index + 1} 数值路径`} className="input" value={row.path} disabled={saving || previewBusy} onChange={(e) => setWindows((rows) => rows.map((item, i) => i === index ? { ...item, path: e.target.value } : item))} placeholder="例如 data.limits.five_hour.used" spellCheck={false} /></div>
                    <div className="form-field"><label htmlFor={`quotaWindowLimit${index}`}>固定上限（可选）</label><input id={`quotaWindowLimit${index}`} className="input" type="number" step="any" value={row.limit} disabled={saving || previewBusy || row.limitPath.trim().length > 0} onChange={(e) => setWindows((rows) => rows.map((item, i) => i === index ? { ...item, limit: e.target.value } : item))} placeholder={row.unit === 'percent' ? '默认 100' : ''} /></div>
                    <div className="form-field"><label htmlFor={`quotaWindowLimitPath${index}`}>上限的 JSON 路径（可选）</label><input id={`quotaWindowLimitPath${index}`} className="input" value={row.limitPath} disabled={saving || previewBusy} onChange={(e) => setWindows((rows) => rows.map((item, i) => i === index ? { ...item, limitPath: e.target.value } : item))} placeholder="例如 data.limits.five_hour.limit" spellCheck={false} /><div className="form-help">与固定上限二选一；填了路径后固定上限不生效。</div></div>
                    <div className="form-field"><label htmlFor={`quotaWindowUnit${index}`}>数值单位</label><SelectField id={`quotaWindowUnit${index}`} value={row.unit} disabled={saving || previewBusy} onChange={(value) => setWindows((rows) => rows.map((item, i) => i === index ? { ...item, unit: value } : item))} options={UNIT_OPTIONS} /></div>
                    <div className="form-field"><label htmlFor={`quotaWindowReset${index}`}>重置时间路径（可选）</label><input id={`quotaWindowReset${index}`} className="input" value={row.resetPath} disabled={saving || previewBusy} onChange={(e) => setWindows((rows) => rows.map((item, i) => i === index ? { ...item, resetPath: e.target.value } : item))} placeholder="例如 data.limits.five_hour.resets_at" spellCheck={false} /><div className="form-help">响应里的时间可以是 ISO 字符串、日期字符串或 Unix 时间戳。</div></div>
                  </div>
                </div>)}
              </section>
            </>}

            {mode === 'auto' && <div className="quota-mode-hint-box">自动模式按服务商 ID 匹配内置适配器。当前内置了按量余额、订阅窗口、Credits 等多种适配器；如果查询失败，卡片会显示上游的真实错误或上次成功快照。没有内置适配器的服务商可以切换到「自定义 JSON 接口」，或者用「高级 YAML」配置 <code>overrides.quota</code>。</div>}

            <div className="quota-preview-actions">
              <button id="quotaTestButton" type="button" className="btn" disabled={saving || previewBusy} onClick={() => void testQuery()}>{previewBusy ? '正在查询上游…' : mode === 'none' ? '验证关闭状态' : '测试查询'}</button>
              <span className="form-help">测试使用当前表单内容（无需先保存），不会写入配置；如果上方填了独立凭据，只用于这次测试和后续保存。</span>
            </div>
            {previewError && <div className="form-error" role="alert">{previewError}</div>}
            {previewCard && <div className="quota-preview-result">
              <div className="quota-preview-head"><strong>提取结果预览</strong><span>实际耗时 {Math.max(0, Math.round(preview.durationMs || 0))} ms</span></div>
              <ProviderQuota card={previewCard} showFooter={false} previewMode />
              {preview.raw !== undefined && <details className="quota-raw"><summary>查看响应 JSON（用于确认路径层级）</summary>
                {preview.raw && (preview.raw as any).truncated
                  ? <div className="form-help">响应过大（{(preview.raw as any).bytes} 字节），仅显示顶层 Key：<code>{(preview.raw as any).topLevelKeys?.join(', ') || '—'}</code>。请根据接口文档填写更深的路径后重新测试。</div>
                  : <pre>{JSON.stringify(preview.raw, null, 2)}</pre>}
              </details>}
            </div>}
            {error && <div className="form-error" role="alert">{error}</div>}

            <div className="form-actions simple-actions"><div className="form-actions-note">保存后立即热加载并刷新余额。自定义查询只读取你填写的 JSON 接口，不会把凭据写入日志；错误响应中的密钥会被脱敏。{mode === 'auto' ? (preservedBuiltin ? `当前保留显式内置适配器：${existing.adapter}` : '自动模式不保存任何自定义查询字段。') : mode === 'none' ? '保存后不再请求上游额度接口。' : '支持 GET / POST / PUT / PATCH / DELETE，支持 Bearer、x-api-key、自定义请求头、URL 查询参数和无鉴权。'}</div><div className="form-actions-buttons"><button type="button" className="btn" disabled={saving || previewBusy} onClick={onClose}>取消</button><button id="quotaSaveButton" type="submit" className="btn btn-primary" disabled={saving || previewBusy}>{saving ? '保存中…' : '保存查询配置'}</button></div></div>
          </form>
        </div>
      </section>
    </div>
  );
  return createPortal(dialog, document.body);
}
