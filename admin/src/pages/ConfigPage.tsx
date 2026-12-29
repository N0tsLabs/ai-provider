import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { ProviderDialog } from '../components/ProviderDialog';
import { AliasGroupEditor, type AliasCandidate, type AliasGroupDraft } from '../components/AliasGroupEditor';
import { ProviderQuota } from '../components/ProviderQuota';
import { QuotaConfigDialog } from '../components/QuotaConfigDialog';
import { useToast } from '../components/Toast';
import { clone, fmtInt, fmtShortTime, isPlainObject, providerPalette } from '../utils';

function ProviderCard({ pc, runtime, quotaCard, onEdit, onToggle, toggling, onDelete, onConfigureQuota }: { pc: any; runtime: any; quotaCard: any; onEdit: () => void; onToggle: () => void; toggling: boolean; onDelete: () => void; onConfigureQuota: () => void }) {
  const isCustom = pc.custom === true, id = String(pc.id || ''), name = pc.name || runtime?.name || id;
  const [a, b, text] = providerPalette(id);
  const ov = isPlainObject(pc.overrides) ? pc.overrides : {};
  const protocolRaw = runtime?.protocol || pc.protocol || ov.protocol || 'auto';
  const protocol = ({ openai: 'OpenAI 兼容', 'openai-chat': 'OpenAI 对话', anthropic: 'Anthropic 兼容', 'openai-responses': 'OpenAI 响应', auto: '自动识别' } as Record<string, string>)[protocolRaw] || protocolRaw;
  const ready = runtime?.ready === true;
  const disabled = runtime?.disabled === true || pc.disabled === true;
  const customModels = isCustom && Array.isArray(pc.models) ? pc.models.map((m: any) => typeof m === 'string' ? m : m?.name).filter(Boolean) : [];
  const enabledModels: string[] = runtime?.enabledModels || customModels;
  const allMode = !isCustom && (pc.enabled_models === 'all' || pc.enabled_models === undefined || pc.enabled_models === null);
  const excluded = allMode && Array.isArray(pc.exclude_models) ? pc.exclude_models.length : 0;
  const manualCount = !isCustom && Array.isArray(pc.enabled_models) ? pc.enabled_models.length : 0;
  const issue = runtime?.issues?.[0];
  return (
    <article className={`config-provider-card${disabled ? ' disabled' : ready ? '' : ' unready'}`}>
      <div className="config-provider-icon" style={{ background: `linear-gradient(145deg, ${a}33, ${b}22)`, color: text }}>{id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || 'AI'}</div>
      <div style={{ minWidth: 0 }}>
        <div className="config-provider-name">{name} <span className="badge">{id}</span> {isCustom ? <span className="badge violet">自定义</span> : <span className="badge info">models.dev</span>}</div>
        <div className="config-provider-meta" title={runtime?.baseUrl || ''}>{protocol} · {runtime?.baseUrl || (isCustom ? pc.base_url || '未填写接口基址' : '使用目录提示/官方默认端点')}</div>
        <div className="config-provider-rules">
          {isCustom ? <span className="rule-chip">自定义 <b>{fmtInt(enabledModels.length)}</b> 个模型</span> : allMode ? <span className="rule-chip">全部启用 + 黑名单{excluded > 0 && <> <b>排除 {excluded}</b></>}</span> : <span className="rule-chip">手动白名单 <b>{manualCount}</b> 个</span>}
          <span className="rule-chip">优先级 <b>{pc.priority ?? 0}</b></span><span className="rule-chip">权重 <b>{pc.weight ?? 1}</b></span>{disabled ? <span className="badge">已禁用</span> : ready ? <span className="badge success dot">就绪</span> : <span className="badge warn dot">未就绪</span>}
        </div>
        {!ready && !disabled && issue && <div className="provider-issues"><span>! {issue}</span></div>}
        {disabled && <div className="provider-disabled-note">此服务商已禁用：不会参与统一入口、模型列表、专属接口和自动降级路由；余额查询和配置仍保留。</div>}
      </div>
      <div className="config-provider-models"><div className="config-models-count">{fmtInt(enabledModels.length)} 个已启用模型</div><div className="config-model-chips">{enabledModels.slice(0, 7).map((m) => <span key={m} className="model-chip" title={m}>{m}</span>)}{enabledModels.length > 7 && <span className="model-chip more">+{enabledModels.length - 7}</span>}{enabledModels.length === 0 && <span className="muted" style={{ fontSize: 10.5 }}>保存并配置凭据后即可调用</span>}</div></div>
      <div className="config-provider-actions"><button type="button" className="btn btn-sm" onClick={onEdit}>编辑</button><button type="button" className={`btn btn-sm${disabled ? ' btn-primary' : ' btn-danger-soft'}`} disabled={toggling} onClick={onToggle}>{toggling ? '处理中…' : disabled ? '启用' : '禁用'}</button><button type="button" className="btn btn-sm btn-danger-soft" onClick={onDelete}>删除</button></div>
      <ProviderQuota card={quotaCard} onConfigure={onConfigureQuota} />
    </article>
  );
}
function YamlAdvanced({ onBack }: { onBack: () => void }) {
  const { toast } = useToast();
  const [data, setData] = useState<any>(null);
  const [yaml, setYaml] = useState('');
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('已载入');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { const d = await api('/admin/api/config'); setData(d); setYaml(d.yaml); setDirty(false); setStatus('已载入'); setError(''); } catch (e) { setError((e as Error).message); } }, []);
  useEffect(() => { void load(); }, [load]);
  async function save() {
    if (!dirty || busy) return; setBusy(true); setStatus('校验并保存中…');
    try { const r = await api('/admin/api/config', { method: 'PUT', body: { yaml } }); toast(`配置已保存并热加载 · v${r.version}`, 'ok'); await load(); }
    catch (e) { setError((e as Error).message); setStatus('保存失败 · 运行中的配置未改变'); toast('配置校验失败，已保留原配置', 'err'); } finally { setBusy(false); }
  }
  async function reload() {
    setBusy(true);
    try { const r = await api('/admin/api/config/reload', { method: 'POST' }); if (r.ok) { toast(r.changed ? `已从磁盘重载 · v${r.version}` : '磁盘文件与当前有效配置一致', 'ok'); await load(); } else { setError(r.error || '重载失败'); setStatus('重载被拒绝 · 运行中的配置未改变'); toast('配置文件无效，继续使用上一份有效配置', 'err'); } }
    catch (e) { toast((e as Error).message, 'err'); } finally { setBusy(false); }
  }
  return (
    <>
      <div className="page-head"><div><div className="lead">高级模式：直接编辑底层 YAML。保存前会完整校验并展开环境变量；失败不会写入文件或替换当前配置。日常添加服务商请用「可视化配置」。</div></div><div className="page-head-actions"><button className="btn btn-sm" onClick={onBack}>← 返回可视化配置</button>{data && <span className="badge info">配置版本 v{data.version}</span>}{data?.lastReloadAt && <span className="badge">最近热加载 {fmtShortTime(Date.parse(data.lastReloadAt))}</span>}</div></div>
      {data?.lastError && <div className="notice danger" style={{ marginBottom: 14 }}><span>!</span><span><strong>上次自动重载被拒绝：</strong>{data.lastError}</span></div>}
      <div className="config-layout">
        <section className="card editor-card"><div className="editor-head"><div className="editor-file"><span className="file-dot" /><span>{data?.path || 'config.yaml'}</span></div><div className="editor-actions"><button className="btn btn-sm" disabled={busy} onClick={() => void reload()}><Icon name="refresh" size={14} />从磁盘重载</button><button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void save()}>保存并热加载</button></div></div>
          <textarea className="yaml-editor" spellCheck={false} autoCapitalize="off" autoComplete="off" aria-label="网关 YAML 配置" value={yaml} onChange={(e) => { setYaml(e.target.value); setDirty(e.target.value !== data?.yaml); setStatus(e.target.value !== data?.yaml ? '有未保存修改' : '已载入'); setError(''); }} />
          {error && <div className="form-error" style={{ margin: '12px 17px' }}>{error}</div>}
          <div className="editor-foot"><span>{yaml.split('\n').length} 行 · {yaml.length} 字符 · YAML</span><span className={`editor-status ${error ? 'bad' : 'ok'}`}>{status}</span></div>
        </section>
        <aside className="config-aside"><div className="aside-card"><h3><Icon name="shield" size={15} /> 密钥安全</h3><p>字面密钥显示为 <code>__GATEWAY_SECRET_PRESERVED__</code>，保存未改动即保留原值；环境变量引用原样显示。上游密钥不会出现在日志或管理接口响应中。</p></div><div className="aside-card"><h3>日常无需编辑 YAML</h3><p>服务商、模型、优先级与凭据都推荐在「可视化配置」中添加。这个高级页面只给需要额外底层字段的用户使用。</p><ul><li>即时生效：<code>providers</code> 增删改、路由、优先级、权重、别名、额度配置。</li><li>需要重启：<code>.env</code> 中的端口与客户端密钥，以及底层存储路径等启动参数。</li></ul></div></aside>
      </div>
    </>
  );
}
function normalizeAliasTargets(value: any): string[] {
  const entries = Array.isArray(value) ? value : [value];
  return entries.map((entry) => {
    if (typeof entry === 'string') return entry.trim();
    if (isPlainObject(entry)) return `${entry.provider || ''}/${entry.model || ''}`;
    return '';
  }).filter((target): target is string => typeof target === 'string' && target.length > 0);
}
export function ConfigPage({ tick }: { tick: number }) {
  const { toast } = useToast();
  const [doc, setDoc] = useState<any>(null);
  const [version, setVersion] = useState(0);
  const [catalog, setCatalog] = useState<any[]>([]);
  const [runtime, setRuntime] = useState<any[]>([]);
  const [viewMode, setViewMode] = useState<'visual' | 'yaml'>('visual');
  const [dialog, setDialog] = useState<{ initial: any | null; nonce: number } | null>(null);
  const [quotaDialog, setQuotaDialog] = useState<{ initial: any; nonce: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [aliasRows, setAliasRows] = useState<AliasGroupDraft[]>([]);
  const [aliasCandidates, setAliasCandidates] = useState<AliasCandidate[]>([]);
  const [aliasBusy, setAliasBusy] = useState(false);
  const [quota, setQuota] = useState<any>(null);
  const [quotaBusy, setQuotaBusy] = useState(false);
  const [togglingId, setTogglingId] = useState('');
  const nonce = useRef(0);
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const [d, c, p, aliasData, quotaData] = await Promise.all([api('/admin/api/config-document'), api('/admin/api/catalog'), api('/admin/api/providers'), api('/admin/api/alias-candidates'), api('/admin/api/quota')]);
      setDoc(d.document); setVersion(d.version); setCatalog(c.providers || []); setRuntime(p.providers || []); setQuota(quotaData);
      setAliasCandidates(aliasData.candidates || []);
      const aliases = isPlainObject(d.document.model_aliases) ? d.document.model_aliases : {};
      setAliasRows(Object.entries(aliases).map(([key, value]) => ({ key, targets: normalizeAliasTargets(value) })));
      setLoading(false);
    } catch (e) { if ((e as any).status !== 401) { setError((e as Error).message); setLoading(false); } }
  }, []);
  useEffect(() => { void load(); }, [load, tick]);
  async function deleteProvider(id: string) {
    if (!window.confirm(`确定删除服务商「${id}」吗？保存后它会立即从路由、模型列表、额度卡片和专属 API 中消失。`)) return;
    const next = clone(doc); next.providers = (next.providers || []).filter((p: any) => p?.id !== id);
    try { const r = await api('/admin/api/config-document', { method: 'PUT', body: { document: next, expectedVersion: version } }); toast(`已删除 ${id} 并热加载 · v${r.version}`, 'ok', 2800); await load(); }
    catch (e) { toast(`删除失败：${(e as Error).message}`, 'err', 4000); }
  }
  async function toggleProvider(id: string) {
    if (togglingId) return;
    setTogglingId(id);
    const next = clone(doc);
    const target = (next.providers || []).find((p: any) => p?.id === id);
    if (!target) { setTogglingId(''); return; }
    const nextDisabled = target.disabled !== true;
    if (nextDisabled) target.disabled = true; else delete target.disabled;
    try {
      const r = await api('/admin/api/config-document', { method: 'PUT', body: { document: next, expectedVersion: version } });
      toast(`${id} 已${nextDisabled ? '禁用' : '启用'}并热加载 · v${r.version}`, 'ok', 2800);
      await load();
    } catch (e) { toast(`${nextDisabled ? '禁用' : '启用'}失败：${(e as Error).message}`, 'err', 4000); }
    finally { setTogglingId(''); }
  }
  async function refreshQuota() {
    if (quotaBusy) return;
    setQuotaBusy(true);
    try { setQuota(await api('/admin/api/quota?refresh=1')); toast('余额与套餐额度已刷新', 'ok', 2200); }
    catch (e) { toast(`刷新余额失败：${(e as Error).message}`, 'err', 3600); }
    finally { setQuotaBusy(false); }
  }
  async function saveQuota(id: string, quota: any) {
    const next = clone(doc);
    const target = (next.providers || []).find((p: any) => p?.id === id);
    if (!target) throw new Error(`当前配置中未找到服务商 ${id}，请刷新页面后重试`);
    if (quota === undefined) {
      if (isPlainObject(target.overrides)) {
        delete target.overrides.quota;
        if (Object.keys(target.overrides).length === 0) delete target.overrides;
      }
      delete target.quota;
    } else {
      if (!isPlainObject(target.overrides)) target.overrides = {};
      target.overrides.quota = quota;
      delete target.quota;
    }
    const r = await api('/admin/api/config-document', { method: 'PUT', body: { document: next, expectedVersion: version } });
    toast(`已保存 ${id} 的额度查询配置并热加载 · v${r.version}`, 'ok', 3200);
    setQuotaDialog(null);
    await load();
  }
  async function saveAliases() {
    if (aliasBusy) return;
    const aliases: Record<string, string[]> = {};
    for (const row of aliasRows) {
      const key = row.key.trim();
      if (!key) { toast('别名组名称不能为空；不需要的组请删除。', 'err', 3500); return; }
      if (row.targets.length === 0) { toast(`别名组 "${key}" 至少需要选择一个模型。`, 'err', 3500); return; }
      if (key in aliases) { toast(`别名组 "${key}" 重复了。`, 'err', 3500); return; }
      aliases[key] = row.targets;
    }
    const next = clone(doc); if (Object.keys(aliases).length) next.model_aliases = aliases; else delete next.model_aliases;
    setAliasBusy(true);
    try { const r = await api('/admin/api/config-document', { method: 'PUT', body: { document: next, expectedVersion: version } }); toast(`模型别名组已保存并热加载 · v${r.version}`, 'ok', 2800); await load(); }
    catch (e) { toast(`保存别名组失败：${(e as Error).message}`, 'err', 4000); }
    finally { setAliasBusy(false); }
  }
  if (viewMode === 'yaml') return <YamlAdvanced onBack={() => { setViewMode('visual'); void load(); }} />;
  if (loading) return <><div className="skeleton" style={{ height: 86, borderRadius: 18, marginBottom: 16 }} /><div className="skeleton" style={{ height: 190, borderRadius: 18, marginBottom: 16 }} /><div className="skeleton" style={{ height: 260, borderRadius: 18 }} /></>;
  if (error || !doc) return <div className="card load-error"><strong>服务商配置读取失败</strong><span>{error}</span></div>;
  const configured: any[] = Array.isArray(doc.providers) ? doc.providers.filter(isPlainObject) : [];
  const runtimeById = new Map(runtime.map((p) => [p.id, p]));
  const readyCount = runtime.filter((p) => p.ready).length;
  const disabledCount = runtime.filter((p) => p.disabled).length;
  return (
    <>
      <div className="page-head"><div><div className="lead"><strong style={{ color: 'var(--text-soft)' }}>这里不需要你手写 YAML。</strong>在可视化表单里添加服务商、填上游凭据、搜索并勾选要开放的模型；保存后所有入口链接和模型列表立即更新。真正的上游 API 密钥只保存在本机配置文件并脱敏显示。</div></div>{configured.length > 0 && <div className="config-tabs"><button type="button" className="config-tab active"><Icon name="shield" size={14} /> 可视化配置</button><button type="button" className="config-tab" onClick={() => setViewMode('yaml')}>高级 YAML</button></div>}</div>
      <div className="config-overview-banner"><div className="co-icon"><Icon name="shield" /></div><div><div className="co-title">你只需要配置「服务商 + 凭据 + 模型」，网关地址、协议转换、日志、额度和路由由系统负责</div><div className="co-desc">已配置 {fmtInt(configured.length)} 个服务商，其中 {fmtInt(readyCount)} 个就绪{disabledCount > 0 ? `，${fmtInt(disabledCount)} 个已禁用` : ''}。{configured.length === 0 ? '点右侧按钮添加第一个；模型由选中的服务商自动带出，不需要逐条手写。' : '修改保存后立即热加载；余额在下方每个服务商卡片中显示。'}</div></div><div className="co-actions"><button type="button" className="btn btn-primary" onClick={() => setDialog({ initial: null, nonce: ++nonce.current })}>+ 添加服务商</button></div></div>
      <section className="card">
        <div className="card-header"><div><div className="card-title"><Icon name="link" /> 已配置的服务商</div><div className="card-sub">每个服务商卡片显示启用状态、当前余额/套餐窗口与本地用量；禁用后立即退出路由和所有模型列表，重新启用即可恢复。</div></div><div className="provider-header-actions"><button type="button" className={`btn btn-sm${quotaBusy ? ' spin' : ''}`} disabled={quotaBusy} onClick={() => void refreshQuota()}><Icon name="refresh" size={14} />刷新余额</button><span className="badge info">配置版本 v{version}</span></div></div>
        {configured.length === 0 ? <div className="config-empty"><div className="empty-state"><div className="empty-icon">＋</div><strong>还没有服务商</strong><p>点击「+ 添加服务商」：选择 models.dev 中的 OpenAI / Anthropic / 第三方服务商，或者添加自定义 vLLM。填好 API 密钥并勾选模型，保存后马上可以请求。</p></div><div style={{ display: 'flex', justifyContent: 'center' }}><button type="button" className="btn btn-primary" onClick={() => setDialog({ initial: null, nonce: ++nonce.current })}>+ 添加第一个服务商</button></div></div>
          : <div className="config-provider-list">{configured.map((pc: any) => <ProviderCard key={pc.id} pc={pc} runtime={runtimeById.get(pc.id)} quotaCard={(quota?.cards || []).find((c: any) => c.providerId === pc.id)} onEdit={() => setDialog({ initial: pc, nonce: ++nonce.current })} onToggle={() => void toggleProvider(pc.id)} toggling={togglingId === pc.id} onDelete={() => void deleteProvider(pc.id)} onConfigureQuota={() => setQuotaDialog({ initial: pc, nonce: ++nonce.current })} />)}</div>}
      </section>
      {configured.length > 0 && <AliasGroupEditor groups={aliasRows} setGroups={setAliasRows} candidates={aliasCandidates} onSave={() => void saveAliases()} saving={aliasBusy} />}
      {dialog && <ProviderDialog key={`${dialog.nonce}-${dialog.initial?.id || 'new'}`} initial={dialog.initial} catalog={catalog} onClose={() => setDialog(null)} onSaved={(v, message) => { setDialog(null); toast(message, 'ok', 3200); void load(); }} />}
      {quotaDialog && <QuotaConfigDialog key={`${quotaDialog.nonce}-${quotaDialog.initial.id}`} initial={quotaDialog.initial} onClose={() => setQuotaDialog(null)} onSave={(quota) => saveQuota(quotaDialog.initial.id, quota)} />}
    </>
  );
}
