import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { SelectField } from './SelectField';
import { CopyButton } from './CopyButton';
import { fmtDuration, fmtInt, fmtTokens, groupModelsByFamily, modelTopPriority, providerPalette, sortModelsByProviderPriority, sortSourcesByPriority } from '../utils';

function SourceTag({ source, rank, primary }: { source: any; rank: number; primary: boolean }) {
  const [a, b, text] = providerPalette(source.providerId);
  const tip = `${source.providerName}（${source.providerId}）· 上游模型 ${source.modelId} · 优先级 ${source.priority} · 权重 ${source.weight}${rank > 1 ? ' · 失败后降级候选' : ''}`;
  return (
    <span className={`source-tag${primary ? ' primary' : ''}`} style={{ '--tag-bg': `${a}22`, '--tag-border': `${a}55`, '--tag-text': text } as any} title={tip}>
      {rank === 1 && <span className="source-tag-crown">★</span>}
      <span className="source-tag-name">{source.providerName}</span>
      <span className="source-tag-priority">优先级 {source.priority}</span>
    </span>
  );
}

/**
 * Searchable catalog of every model exposed by /v1/models. Models are grouped
 * by family; inside each family the highest-priority provider's models come
 * first. Sources are shown in routing order: highest priority first, remaining
 * providers are fallback candidates for the same bare model name.
 */
export function ModelDirectory({ data }: { data: any }) {
  const models: any[] = data?.models || [];
  const [query, setQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState('');
  const [testingIds, setTestingIds] = useState<Set<string>>(() => new Set());
  const [testResults, setTestResults] = useState<Record<string, any>>({});
  const [collapsedFamilies, setCollapsedFamilies] = useState<Set<string>>(() => new Set());
  const providerOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of models) for (const s of m.sources || []) map.set(s.providerId, s.providerName || s.providerId);
    return [{ value: '', label: '全部服务商' }, ...[...map.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label }))];
  }, [models]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (providerFilter && !(m.sources || []).some((s: any) => s.providerId === providerFilter)) return false;
      if (!q) return true;
      const haystack = [m.id, m.displayName, m.aliasTarget || '', ...(m.aliasTargets || []), ...(m.sources || []).flatMap((s: any) => [s.providerId, s.providerName, s.modelId])].join(' ').toLowerCase();
      return haystack.includes(q);
    });
  }, [models, query, providerFilter]);
  const active = query.trim() !== '' || providerFilter !== '';
  const orderedModels = useMemo(() => sortModelsByProviderPriority(filtered), [filtered]);
  const modelGroups = useMemo(() => groupModelsByFamily(orderedModels, (m: any) => m.id, (m: any) => m.displayName || ''), [orderedModels]);
  useEffect(() => { setCollapsedFamilies(new Set()); }, [query, providerFilter]);
  const allFamiliesCollapsed = modelGroups.length > 0 && modelGroups.every((group) => collapsedFamilies.has(group.key));
  const anyFamilyCollapsed = modelGroups.some((group) => collapsedFamilies.has(group.key));
  function testModel(id: string) {
    localStorage.setItem('ai_gateway_playground_model', id);
    location.hash = 'playground';
  }
  async function quickTest(id: string) {
    if (testingIds.has(id)) return;
    setTestingIds((prev) => new Set(prev).add(id));
    try {
      const result = await api('/admin/api/models/test', { method: 'POST', body: { model: id } });
      setTestResults((prev) => ({ ...prev, [id]: result }));
    } catch (error) {
      setTestResults((prev) => ({ ...prev, [id]: { ok: false, latencyMs: 0, error: (error as Error).message || '测试失败' } }));
    } finally {
      setTestingIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }
  }
  return (
    <section className="card model-directory-card" id="modelDirectory">
      <div className="card-header">
        <div>
          <div className="card-title"><Icon name="model" /> 当前全部模型</div>
          <div className="card-sub">按模型系列分组展示；同一系列内，优先提供该模型的服务商优先级越高，模型越靠前。彩色标签按路由顺序显示来源与优先级，失败时按此顺序降级。</div>
        </div>
        <div className="model-dir-stats">
          <span className="badge info"><b>{fmtInt(models.length)}</b>&nbsp;个模型</span>
          <span className="badge"><b>{fmtInt(data?.providerCount || 0)}</b>&nbsp;家服务商</span>
          {data?.conflictCount > 0 && <span className="badge warn">重名冲突&nbsp;<b>{fmtInt(data.conflictCount)}</b></span>}
        </div>
      </div>
      {data?.conflictCount > 0 && (
        <div className="model-conflict-note">
          <Icon name="shield" size={15} />
          <span>发现 <strong>{fmtInt(data.conflictCount)}</strong> 个重名模型。直接使用裸模型名时，网关优先选择 ★ 标记的最高优先级服务商；其余服务商作为降级候选。可在「服务商 → 编辑」里调整优先级。</span>
        </div>
      )}
      <div className="model-dir-tools">
        <div className="model-dir-search"><Icon name="search" size={15} /><input id="modelDirectorySearch" className="input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索模型 ID、名称或服务商…" autoComplete="off" spellCheck={false} />{query && <button type="button" className="icon-btn" aria-label="清除搜索" onClick={() => setQuery('')}>✕</button>}</div>
        <SelectField value={providerFilter} onChange={setProviderFilter} options={providerOptions} className="model-dir-provider-filter" ariaLabel="按服务商筛选模型" />
        <div className="family-bulk-actions">
          <button type="button" className="btn btn-sm" disabled={modelGroups.length === 0 || allFamiliesCollapsed} title="收起所有模型系列，只保留分组标题" onClick={() => setCollapsedFamilies(new Set(modelGroups.map((group) => group.key)))}>折叠全部</button>
          <button type="button" className="btn btn-sm" disabled={modelGroups.length === 0 || !anyFamilyCollapsed} title="展开所有模型系列，显示每个分组内的模型" onClick={() => setCollapsedFamilies(new Set())}>展开全部</button>
        </div>
        <span className="model-dir-count">{active ? `匹配 ${fmtInt(filtered.length)} / ${fmtInt(models.length)} 个` : `共 ${fmtInt(models.length)} 个`}</span>
      </div>
      {filtered.length === 0 ? (
        <div className="empty-state"><div className="empty-icon">◇</div><strong>{models.length === 0 ? '还没有可用的模型' : '没有匹配的模型'}</strong><p>{models.length === 0 ? '请先到「服务商」页面添加服务商、填写凭据并勾选要开放的模型。' : '换一个关键词，或清除服务商筛选后重试。'}</p>{models.length === 0 ? <button type="button" className="btn btn-primary btn-sm" onClick={() => { location.hash = 'config'; }}>去配置服务商 →</button> : active && <button type="button" className="btn btn-sm" onClick={() => { setQuery(''); setProviderFilter(''); }}>清除筛选</button>}</div>
      ) : (
        <div className="model-directory-scroll">
          <div className="model-directory-list">
            {modelGroups.map((group) => {
              const collapsed = collapsedFamilies.has(group.key);
              const highestPriority = modelTopPriority(group.models[0] as any);
              return <section className="model-list-family" key={group.key}>
                <div className="model-list-family-head">
                  <button type="button" className="model-family-toggle" aria-expanded={!collapsed} onClick={() => setCollapsedFamilies((previous) => { const next = new Set(previous); if (next.has(group.key)) next.delete(group.key); else next.add(group.key); return next; })}>
                    <Icon name="chevron" size={13} /><strong>{group.label}</strong><span className="model-family-count">{fmtInt(group.models.length)} 个模型</span>
                    {highestPriority !== null && <span className="model-family-priority" title="此系列内的模型按最高服务商优先级从高到低排列">最高优先级 <b>{highestPriority}</b></span>}
                  </button>
                </div>
                {!collapsed && <div className="model-list-family-rows">{group.models.map((m: any) => {
                  const orderedSources = sortSourcesByPriority(m.sources);
                  const shownSources = orderedSources.slice(0, 2);
                  const hiddenSources = orderedSources.slice(2);
                  return <article key={m.id} className={`model-card model-directory-row${m.conflict ? ' conflict' : ''}`} data-model-id={m.id}>
                    <div className="model-card-head">
                      <code className="model-dir-id" title={m.id}>{m.id}</code>
                      {(m.isAlias || m.isProviderQualified || m.conflict || m.reasoning || m.toolCall) && <div className="model-card-badges">
                        {m.isAlias && <span className="badge violet" title={`别名组：${(m.aliasTargets?.length ? m.aliasTargets : [m.aliasTarget]).join(' / ')}`}>{(m.aliasTargets?.length || 0) > 1 ? `别名组 · ${m.aliasTargets.length} 个模型` : `别名 → ${m.aliasTarget}`}</span>}
                        {m.isProviderQualified && <span className="badge info">固定服务商</span>}
                        {m.conflict && <span className="badge warn dot" title="存在多个同名来源；此处按最高服务商优先级排序">重名 · 按优先级</span>}
                        {m.reasoning && <span className="model-mini-badge reasoning">推理</span>}
                        {m.toolCall && <span className="model-mini-badge tool">工具</span>}
                      </div>}
                    </div>
                    {(m.displayName && m.displayName !== m.id || m.contextWindow || m.sources?.length > 1) && <div className="model-dir-sub">
                      {m.displayName && m.displayName !== m.id && <span>{m.displayName}</span>}
                      {m.contextWindow && <span>{fmtTokens(m.contextWindow)} 上下文</span>}
                      {m.sources?.length > 1 && <span>{fmtInt(m.sources.length)} 个候选服务商</span>}
                    </div>}
                    {orderedSources.length > 0 && <div className="model-dir-sources" aria-label="模型来源与路由优先级">
                      {shownSources.map((s: any, i: number) => (
                        <span key={`${s.providerId}-${s.modelId}`} className="source-tag-wrap">
                          {i > 0 && <span className={`source-order-arrow${m.conflict ? ' conflict' : ''}`} title="优先级递减，失败后降级">→</span>}
                          <SourceTag source={s} rank={i + 1} primary={i === 0} />
                        </span>
                      ))}
                      {hiddenSources.length > 0 && <span className="source-tag-more" title={`更多降级来源（按优先级）：${hiddenSources.map((s: any) => `${s.providerName} 优先级 ${s.priority}`).join(' / ')}`}>+{hiddenSources.length} 个降级来源</span>}
                    </div>}
                    {testResults[m.id] && <div className={`model-test-result ${testResults[m.id].ok ? 'ok' : 'fail'}`} role="status">
                      {testResults[m.id].ok
                        ? `连通 · ${fmtDuration(testResults[m.id].latencyMs)}${testResults[m.id].providerName ? ` · ${testResults[m.id].providerName}` : ''}`
                        : `不通 · ${testResults[m.id].statusCode ? `HTTP ${testResults[m.id].statusCode} · ` : ''}${testResults[m.id].latencyMs ? `${fmtDuration(testResults[m.id].latencyMs)} · ` : ''}${testResults[m.id].error || '请求失败'}`}
                    </div>}
                    <div className="model-card-actions">
                      <CopyButton value={m.id} label={`模型名称 ${m.id}`} className="model-id-copy" />
                      <button type="button" className="btn btn-sm model-test-btn" disabled={testingIds.has(m.id)} onClick={() => void quickTest(m.id)} title="用最小请求检查模型是否连通并测量延迟，只消耗极少 token"><Icon name="latency" size={12} />{testingIds.has(m.id) ? '测试中…' : '测试'}</button>
                      <button type="button" className="btn btn-sm model-chat-btn" onClick={() => testModel(m.id)} title={`在对话测试中使用 ${m.id}`}><Icon name="chat" size={12} />对话测试</button>
                    </div>
                  </article>;
                })}</div>}
              </section>;
            })}
          </div>
        </div>
      )}
    </section>
  );
}
