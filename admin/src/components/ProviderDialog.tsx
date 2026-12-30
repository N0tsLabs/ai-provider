import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { Combobox } from './Combobox';
import { SelectField } from './SelectField';
import { Icon } from '../icons';
import { CopyButton } from './CopyButton';
import { clone, fmtInt, groupModelsByFamily, isPlainObject, updateVisibleSelection } from '../utils';
import { useToast } from './Toast';

type Mode = 'known' | 'custom';
interface TestedModel { id: string; name: string; known?: boolean }
const PROTOCOL_LABELS: Record<string, string> = { openai: 'OpenAI 兼容', anthropic: 'Anthropic 兼容', 'openai-responses': 'OpenAI 响应', auto: '自动识别' };

/**
 * Deliberately small Add Provider dialog. Two choices only:
 *   1) choose a supported provider, enter its API Key, test & fetch models;
 *   2) completely custom: Base URL + protocol + optional Key, test & fetch models.
 * Everything like pricing metadata, routing fields, OAuth tokens or quotas is
 * an implementation detail handled by the gateway / advanced YAML editor.
 */
export function ProviderDialog({ initial, catalog, onClose, onSaved }: { initial?: any | null; catalog: any[]; onClose: () => void; onSaved: (version: number, message: string) => void }) {
  const { toast } = useToast();
  const isEdit = !!initial;
  const [mode, setMode] = useState<Mode>(initial?.custom ? 'custom' : 'known');
  const [providerId, setProviderId] = useState<string>(initial && !initial.custom ? initial.id : '');
  const [customId, setCustomId] = useState<string>(initial?.custom ? initial.id : '');
  const [baseUrl, setBaseUrl] = useState<string>(initial?.custom ? initial.base_url || '' : '');
  const [protocol, setProtocol] = useState<string>(initial?.custom ? initial.protocol || 'openai' : 'openai');
  const [apiKey, setApiKey] = useState('');
  const [priority, setPriority] = useState(String(initial?.priority ?? 100));
  const [tested, setTested] = useState<TestedModel[] | null>(initial?.custom && Array.isArray(initial.models) && initial.models.length > 0 ? initial.models.map((m: any) => ({ id: typeof m === 'string' ? m : m.name, name: typeof m === 'object' ? m.display_name || m.name : m })) : null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initial?.custom && Array.isArray(initial.models) ? initial.models.map((m: any) => typeof m === 'string' ? m : m.name) : []));
  const [modelSearch, setModelSearch] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const existingKey = initial ? (initial.api_key ?? initial.credentials?.api_key ?? initial.overrides?.api_key ?? '') : '';
  const keyPlaceholder = isEdit && existingKey ? '已保存密钥 · 留空保持不变（可直接测试连接）' : mode === 'custom' ? '填上游 API 密钥（本地无鉴权可留空）' : '填写 API 密钥';
  const availableProviders = useMemo(() => catalog.map((p) => ({ value: p.id, label: p.name || p.id, hint: p.id !== p.name ? p.id : undefined })), [catalog]);
  const selectedCatalogProvider = useMemo(() => catalog.find((p) => p.id === providerId), [catalog, providerId]);
  const catalogProtocol = selectedCatalogProvider?.apiProtocol
    || selectedCatalogProvider?.defaultProtocol
    || (selectedCatalogProvider?.apiHint ? 'openai' : undefined);
  const savedKnownBaseUrl = isEdit && mode === 'known' ? (initial?.overrides?.base_url || initial?.base_url || null) : null;
  const savedKnownProtocol = isEdit && mode === 'known' ? (initial?.overrides?.protocol || initial?.protocol || catalogProtocol) : catalogProtocol;
  const knownProtocol = savedKnownProtocol || catalogProtocol;
  const selectedApiAddress = mode === 'known'
    ? savedKnownBaseUrl || selectedCatalogProvider?.apiUrl || (catalogProtocol ? (selectedCatalogProvider?.defaultBaseUrls?.[catalogProtocol] || selectedCatalogProvider?.apiHint) : null) || null
    : null;
  const probedModels = useMemo(() => { const q = modelSearch.trim().toLowerCase(); return (tested || []).filter((m) => !q || `${m.id} ${m.name}`.toLowerCase().includes(q)); }, [tested, modelSearch]);
  const modelGroups = useMemo(() => groupModelsByFamily(probedModels, (m) => m.id, (m) => m.name), [probedModels]);
  useEffect(() => { setCollapsedGroups(new Set()); }, [modelSearch]);
  const targetId = isEdit ? initial.id : mode === 'known' ? providerId : customId.trim();
  const invalidate = () => { setTested(null); setSelected(new Set()); setModelSearch(''); setError(''); };
  const visibleIds = probedModels.map((m) => m.id);
  const visibleSelectedCount = visibleIds.reduce((count, id) => count + (selected.has(id) ? 1 : 0), 0);
  const hasSearch = modelSearch.trim() !== '';
  const allVisibleSelected = visibleIds.length > 0 && visibleSelectedCount === visibleIds.length;
  const allGroupsCollapsed = modelGroups.length > 0 && modelGroups.every((group) => collapsedGroups.has(group.key));
  const anyGroupCollapsed = modelGroups.some((group) => collapsedGroups.has(group.key));
  const canSaveModels = isEdit ? (tested === null || (tested.length > 0 && selected.size > 0)) : (tested !== null && tested.length > 0 && selected.size > 0);
  const updateVisible = (select: boolean) => setSelected((previous) => updateVisibleSelection(previous, visibleIds, select));
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !testing && !saving) onClose(); };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = previous; };
  }, [onClose, testing, saving]);
  async function testConnection() {
    if (testing) return;
    setError('');
    if (!targetId) { setError(mode === 'known' ? '请先选择一个服务商' : '请填写自定义服务商名称'); return; }
    if (mode === 'custom' && !baseUrl.trim()) { setError('请填写上游接口基址（Base URL）'); return; }
    if (!isEdit && !apiKey.trim() && !(mode === 'custom' && protocol !== 'anthropic')) {
      // Custom OpenAI-style local servers may be unauthenticated; official known
      // providers always require a key. Anthropic-style custom usually needs one.
      if (mode === 'known') { setError('请填写 API 密钥后再测试'); return; }
    }
    setTesting(true); setTested(null); setSelected(new Set()); setModelSearch('');
    try {
      const payload: any = { mode, apiKey: apiKey.trim() || undefined };
      if (mode === 'known') payload.providerId = targetId;
      else { payload.baseUrl = baseUrl.trim(); payload.protocol = protocol; }
      if (isEdit) payload.savedProviderId = initial.id;
      const result = await api('/admin/api/provider-probe', { method: 'POST', body: payload });
      if (!result.ok) { setError(result.error || '连接测试失败'); return; }
      const fetched: TestedModel[] = result.models || [];
      let initialSelection: string[];
      if (isEdit) {
        let existingIds: string[] = [];
        if (mode === 'known') {
          if (Array.isArray(initial.enabled_models)) existingIds = initial.enabled_models;
          else existingIds = fetched.map((m) => m.id).filter((id) => !(initial.exclude_models || []).includes(id));
        } else existingIds = (initial.models || []).map((m: any) => typeof m === 'string' ? m : m.name);
        initialSelection = fetched.filter((m) => existingIds.includes(m.id)).map((m) => m.id);
      } else initialSelection = fetched.map((m) => m.id);
      setTested(fetched); setSelected(new Set(initialSelection));
      toast(`连接成功，获取到 ${result.count} 个模型，请勾选要配置的模型`, 'ok', 2600);
    } catch (e) { setError((e as Error).message); }
    finally { setTesting(false); }
  }
  function buildProvider(): any {
    if (!targetId) throw new Error(mode === 'known' ? '请选择一个服务商' : '请填写自定义服务商名称');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(targetId)) throw new Error('自定义服务商名称只能使用字母、数字、点、下划线和连字符，且以字母或数字开头');
    if (!isEdit && tested === null) throw new Error('请先点击“测试并获取模型”，确认连接成功后再添加');
    if (tested !== null && tested.length === 0) throw new Error('未获取到可配置的模型，请重新测试或取消后保留原有模型');
    const priorityValue = Number(priority);
    if (!Number.isFinite(priorityValue)) throw new Error('优先级必须是数字（数字越大越优先）');
    const chosen = tested === null ? [] : tested.filter((m) => selected.has(m.id));
    if (tested !== null && chosen.length === 0) throw new Error('请至少勾选一个要配置的模型');
    if (mode === 'known') {
      const next: any = initial ? clone(initial) : { id: targetId, credentials: {}, enabled_models: 'all', priority: priorityValue, weight: 1 };
      next.priority = priorityValue;
      if (!isPlainObject(next.credentials)) next.credentials = {};
      if (apiKey.trim()) {
        if (isEdit && initial?.overrides && isPlainObject(initial.overrides) && 'api_key' in initial.overrides) next.overrides.api_key = apiKey.trim();
        else if (isEdit && initial && 'api_key' in initial) next.api_key = apiKey.trim();
        else next.credentials.api_key = apiKey.trim();
      }
      if (isEdit && !next.credentials.api_key && !next.api_key && !next.overrides?.api_key) throw new Error('请填写 API 密钥后再保存');
      // Without a new probe, preserve the existing model selection and only
      // save other edits (priority, API key, endpoint). A successful probe
      // replaces the selection with the checked models.
      if (tested !== null) {
        next.enabled_models = chosen.map((m) => m.id);
        delete next.exclude_models;
        const supplemental = chosen.filter((m) => m.known === false).map((m) => {
          const old = (initial?.models || []).find((x: any) => (typeof x === 'string' ? x : x.name) === m.id);
          const base = typeof old === 'object' && old ? clone(old) : {};
          return { ...base, name: m.id, ...(m.name && m.name !== m.id ? { display_name: m.name } : {}) };
        });
        if (supplemental.length > 0) next.models = supplemental; else delete next.models;
      }
      return next;
    }
    if (!baseUrl.trim()) throw new Error('请填写上游接口基址（Base URL）');
    let parsed: URL;
    try { parsed = new URL(baseUrl.trim()); } catch { throw new Error('上游接口基址格式不正确，应以 http:// 或 https:// 开头'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('上游接口基址只支持 http:// 或 https://');
    const next: any = initial?.custom ? clone(initial) : { id: targetId, custom: true, priority: priorityValue, weight: 1 };
    next.priority = priorityValue;
    next.name = initial?.name || targetId;
    next.base_url = baseUrl.trim().replace(/\/+$/, '');
    next.protocol = protocol;
    if (apiKey.trim()) { next.api_key = apiKey.trim(); delete next.auth; if (isPlainObject(next.credentials)) delete next.credentials.api_key; }
    else if (!isEdit) next.auth = 'none';
    if (tested !== null) {
      next.models = chosen.map((m) => {
        const old = initial?.custom ? (initial.models || []).find((x: any) => (typeof x === 'string' ? x : x.name) === m.id) : undefined;
        const base = typeof old === 'object' && old ? clone(old) : {};
        return { ...base, name: m.id, ...(m.name && m.name !== m.id ? { display_name: m.name } : {}) };
      });
    }
    delete next.enabled_models; delete next.exclude_models;
    return next;
  }
  async function save(event: FormEvent) {
    event.preventDefault(); if (saving || testing) return; setError('');
    let next: any;
    try { next = buildProvider(); } catch (e) { setError((e as Error).message); return; }
    setSaving(true);
    try {
      const docData = await api('/admin/api/config-document');
      const doc = clone(docData.document); if (!Array.isArray(doc.providers)) doc.providers = [];
      const index = doc.providers.findIndex((p: any) => p.id === targetId);
      if (index >= 0) doc.providers[index] = next; else doc.providers.push(next);
      const result = await api('/admin/api/config-document', { method: 'PUT', body: { document: doc, expectedVersion: docData.version } });
      onSaved(result.version, `${isEdit ? '已更新' : '已添加'} ${targetId}，可以开始使用了 · v${result.version}`);
    } catch (e) { setError((e as Error).message); setSaving(false); }
  }
  const dialog = (
    <div className="overlay provider-overlay show-provider" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !testing && !saving) onClose(); }}>
      <section className="provider-dialog simple-provider-dialog" role="dialog" aria-modal="true" aria-labelledby="providerDialogTitle">
        <div className="provider-dialog-head">
          <div><div className="eyebrow">{isEdit ? '编辑服务商' : '添加服务商'}</div><h2 id="providerDialogTitle">{isEdit ? `编辑 ${initial.name || initial.id}` : '添加服务商'}</h2><div className="card-sub">{isEdit ? '可以直接保存优先级等修改并沿用原有模型；只有重新测试并勾选模型才会替换现有模型。密钥留空表示沿用已保存的密钥。' : '选择服务商或完全自定义，填写 API 密钥，测试获取模型后即可添加。'}</div></div>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={testing || saving} onClick={onClose}>✕</button>
        </div>
        <div className="provider-dialog-body">
          <form className="provider-form simple-form" onSubmit={save} noValidate>
            {!isEdit && <div className="provider-type-grid simple-choice-grid">
              <label className={`provider-type-option${mode === 'known' ? ' selected' : ''}`}><input type="radio" name="addMode" checked={mode === 'known'} onChange={() => { setMode('known'); invalidate(); }} /><span className="provider-type-radio" /><span><span className="provider-type-name">选择服务商</span><span className="provider-type-desc">OpenAI、Anthropic、OpenRouter、DeepSeek 等常见服务商</span></span></label>
              <label className={`provider-type-option${mode === 'custom' ? ' selected' : ''}`}><input type="radio" name="addMode" checked={mode === 'custom'} onChange={() => { setMode('custom'); invalidate(); }} /><span className="provider-type-radio" /><span><span className="provider-type-name">完全自定义</span><span className="provider-type-desc">自己填写接口基址和协议，例如本地 vLLM、公司内网代理</span></span></label>
            </div>}
             {mode === 'known' ? <>
              <div className="form-field"><label htmlFor="addProviderSelect">选择服务商 <span className="muted" style={{ fontWeight: 400 }}>· 已加载 {fmtInt(availableProviders.length)} 个，可直接输入名称或 ID 搜索</span></label>
                {isEdit ? <input className="input" value={initial.name && initial.name !== initial.id ? `${initial.name}（${initial.id}）` : initial.id} readOnly /> : <Combobox id="addProviderSelect" value={providerId} onChange={(v) => { setProviderId(v); invalidate(); }} options={availableProviders} placeholder="搜索全部服务商，例如 Groq、Mistral、DeepSeek、OpenAI…" />}
                {mode === 'known' && <div className={`provider-api-preview${selectedApiAddress ? '' : ' missing'}`}>
                  <span className="provider-api-label">API 地址</span>
                  {knownProtocol && <span className="provider-api-protocol">{PROTOCOL_LABELS[knownProtocol] || knownProtocol}</span>}
                  <code title={selectedApiAddress || ''}>{selectedApiAddress || (providerId ? '选中服务商未提供默认 API 地址' : '选择服务商后显示默认 API 地址')}</code>
                  {selectedApiAddress && <CopyButton value={selectedApiAddress} label="服务商 API 地址" className="provider-api-copy" />}
                </div>}
              </div>
               <div className="form-field"><label htmlFor="addProviderKey">API 密钥</label><div className="secret-input-wrap"><input id="addProviderKey" className="input" type="password" autoComplete="new-password" value={apiKey} onChange={(e) => { setApiKey(e.target.value); invalidate(); }} placeholder={keyPlaceholder} /><button type="button" className="icon-btn" onClick={() => { const el = document.getElementById('addProviderKey') as HTMLInputElement; if (el) el.type = el.type === 'password' ? 'text' : 'password'; }}>◉</button></div></div>
            </> : <>
              <div className="form-grid">
                <div className="form-field"><label htmlFor="addCustomId">服务商名称 / ID</label><input id="addCustomId" className="input" value={customId} readOnly={isEdit} onChange={(e) => { setCustomId(e.target.value); invalidate(); }} placeholder="例如 my-vllm" spellCheck={false} /></div>
                <div className="form-field"><label htmlFor="addCustomProtocol">接口协议</label><SelectField id="addCustomProtocol" value={protocol} disabled={isEdit ? false : false} onChange={(v) => { setProtocol(v); invalidate(); }} options={[{ value: 'openai', label: 'OpenAI 兼容（最常见）' }, { value: 'anthropic', label: 'Anthropic / Claude 兼容' }, { value: 'openai-responses', label: 'OpenAI Responses' }]} /></div>
                <div className="form-field span-2"><label htmlFor="addCustomBase">上游接口基址（Base URL）</label><input id="addCustomBase" className="input" value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); invalidate(); }} placeholder="例如 http://192.168.1.10:8000/v1" spellCheck={false} /><div className="form-help">填到 <code>/v1</code> 或服务商要求的 API 前缀，不需要自己拼 <code>/models</code>；测试时网关会请求「接口基址 + <code>/models</code>」。</div></div>
              </div>
              <div className="form-field"><label htmlFor="addCustomKey">API 密钥（本地服务不需要鉴权时可留空）</label><div className="secret-input-wrap"><input id="addCustomKey" className="input" type="password" autoComplete="new-password" value={apiKey} onChange={(e) => { setApiKey(e.target.value); invalidate(); }} placeholder={keyPlaceholder} /><button type="button" className="icon-btn" onClick={() => { const el = document.getElementById('addCustomKey') as HTMLInputElement; if (el) el.type = el.type === 'password' ? 'text' : 'password'; }}>◉</button></div></div>
             </>}
            <div className="form-field provider-priority-field"><label htmlFor="addProviderPriority">服务商优先级</label><div className="priority-input-row"><input id="addProviderPriority" className="input" type="number" step="1" value={priority} onChange={(e) => setPriority(e.target.value)} /><span>数字越大越优先</span></div><div className="form-help">多个服务商都能提供同一个模型时，优先使用这里数字更大的服务商；失败会按优先级依次降级到下一家。</div></div>
            <div className="probe-row">
              <button type="button" className="btn" disabled={testing || saving} onClick={() => void testConnection()}>{testing ? <><span className="combobox-spinner inline" />正在测试并获取模型…</> : <><Icon name="refresh" size={15} />{tested ? '重新测试并获取模型' : '测试并获取模型'}</>}</button>
              <span className="probe-hint">{tested ? '连接已验证，请勾选要配置的模型' : '只读取上游模型列表，不会发起对话或消耗推理额度'}</span>
            </div>
            {error && <div className="form-error" role="alert">{error}</div>}
            {tested && <div className="probe-result">
              <div className="probe-result-head"><span className="probe-ok"><Icon name="check" size={14} /></span><strong>连接成功 · 获取到 {fmtInt(tested.length)} 个模型</strong><span className="probe-selected-count">已选择 <b>{fmtInt(selected.size)}</b> 个</span></div>
              <div className="probe-select-tools">
                <div className="combobox" style={{ flex: 1, minWidth: 150 }}><div className="combobox-input-wrap"><Icon name="search" size={14} className="combobox-search-icon" /><input id="probeModelSearch" className="input combobox-input" placeholder="搜索模型 ID / 名称…" value={modelSearch} onChange={(e) => setModelSearch(e.target.value)} autoComplete="off" /></div></div>
                <button type="button" className="btn btn-sm" disabled={modelGroups.length === 0 || allGroupsCollapsed} title="收起所有模型系列，只保留分组标题" onClick={() => setCollapsedGroups(new Set(modelGroups.map((group) => group.key)))}>折叠全部</button>
                <button type="button" className="btn btn-sm" disabled={modelGroups.length === 0 || !anyGroupCollapsed} title="展开所有模型系列，显示每个分组内的模型" onClick={() => setCollapsedGroups(new Set())}>展开全部</button>
                <button type="button" className="btn btn-sm" disabled={probedModels.length === 0 || allVisibleSelected} title={hasSearch ? '只全选当前搜索结果，已选中的其他模型会保留' : '选择获取到的全部模型'} onClick={() => updateVisible(true)}>{hasSearch ? '全选当前' : '全选全部'}</button>
                <button type="button" className="btn btn-sm" disabled={visibleSelectedCount === 0} title={hasSearch ? '只取消当前搜索结果的选中状态，其他已选模型会保留' : '取消选择全部模型'} onClick={() => updateVisible(false)}>{hasSearch ? '取消当前' : '取消全选'}</button>
              </div>
              <div className="probe-selection-hint" aria-live="polite">
                {hasSearch
                  ? <>当前搜索到 <b>{fmtInt(probedModels.length)}</b> 个模型，其中已选 <b>{fmtInt(visibleSelectedCount)}</b> 个。全选 / 取消只作用于当前搜索结果，之前选中的其他模型会保留。</>
                  : <>当前显示全部 <b>{fmtInt(tested.length)}</b> 个模型，已选中 <b>{fmtInt(selected.size)}</b> 个。「取消全选」会取消所有模型。</>}
              </div>
              <div className="probe-select-list" role="group" aria-label="选择要配置的模型">
                {modelGroups.map((group) => {
                  const groupIds = group.models.map((m) => m.id);
                  const groupSelected = groupIds.reduce((count, id) => count + (selected.has(id) ? 1 : 0), 0);
                  const allSelected = groupIds.length > 0 && groupSelected === groupIds.length;
                  const collapsed = collapsedGroups.has(group.key);
                  return <section className={`model-family-group${collapsed ? ' collapsed' : ''}`} key={group.key}>
                    <div className="model-family-head">
                      <input type="checkbox" className="model-family-check" checked={allSelected} ref={(el) => { if (el) el.indeterminate = groupSelected > 0 && !allSelected; }} onChange={() => setSelected((previous) => updateVisibleSelection(previous, groupIds, !allSelected))} aria-label={`选择 ${group.label} 全组`} title={`选择 / 取消 ${group.label} 全部模型`} />
                      <button type="button" className="model-family-toggle" onClick={() => setCollapsedGroups((previous) => { const next = new Set(previous); if (next.has(group.key)) next.delete(group.key); else next.add(group.key); return next; })} aria-expanded={!collapsed}><Icon name="chevron" size={13} /><strong>{group.label}</strong><span className="model-family-count">{fmtInt(group.models.length)} 个模型</span><span className="model-family-selected">{groupSelected > 0 ? `已选 ${fmtInt(groupSelected)}` : '未选择'}</span></button>
                    </div>
                    {!collapsed && <div className="model-family-models">{group.models.map((m) => <label key={m.id} className="model-option">
                      <input type="checkbox" checked={selected.has(m.id)} onChange={(e) => { setSelected((prev) => { const next = new Set(prev); if (e.target.checked) next.add(m.id); else next.delete(m.id); return next; }); }} />
                      <div className="model-option-body"><div className="model-option-id">{m.id}</div>{m.name && m.name !== m.id && <div className="model-option-name">{m.name}</div>}</div>
                      {mode === 'known' && m.known === false && <span className="model-mini-badge">目录未收录 · 仍可调用</span>}
                    </label>)}</div>}
                  </section>;
                })}
                {probedModels.length === 0 && <div className="models-empty-filter">没有匹配搜索条件的模型</div>}
              </div>
            </div>}
            <div className="form-actions simple-actions"><div className="form-actions-note">{isEdit ? '编辑时未重新测试模型会保留原模型选择；重新测试后只保存新勾选的模型。保存后立即生效，无需重启。' : '只保存你勾选的模型，保存后立即生效，无需重启。'}上游密钥只保存在本机配置，不会写入日志或回显。</div><div className="form-actions-buttons"><button type="button" className="btn" disabled={testing || saving} onClick={onClose}>取消</button><button type="submit" className="btn btn-primary" disabled={saving || testing || !canSaveModels}>{saving ? '保存中…' : isEdit ? '保存修改' : '添加服务商'}</button></div></div>
          </form>
        </div>
      </section>
    </div>
  );
  return createPortal(dialog, document.body);
}
