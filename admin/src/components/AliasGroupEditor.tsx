import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { Icon } from '../icons';
import { fmtInt, updateVisibleSelection } from '../utils';

export interface AliasGroupDraft { key: string; targets: string[] }
export interface AliasCandidate { target: string; providerId: string; providerName: string; modelId: string; displayName?: string; reasoning?: boolean; toolCall?: boolean }

export function AliasGroupEditor({ groups, setGroups, candidates, onSave, saving }: {
  groups: AliasGroupDraft[];
  setGroups: Dispatch<SetStateAction<AliasGroupDraft[]>>;
  candidates: AliasCandidate[];
  onSave: () => void;
  saving: boolean;
}) {
  const [expanded, setExpanded] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const candidateByTarget = useMemo(() => new Map(candidates.map((c) => [c.target, c])), [candidates]);
  useEffect(() => { setQuery(''); }, [expanded]);
  const activeGroup = expanded !== null ? groups[expanded] : undefined;
  const activeTargets = activeGroup?.targets || [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) => `${c.target} ${c.providerId} ${c.providerName} ${c.modelId} ${c.displayName || ''}`.toLowerCase().includes(q));
  }, [candidates, query]);
  const visibleTargets = filtered.map((c) => c.target);
  const selectedVisible = visibleTargets.reduce((count, target) => count + (activeTargets.includes(target) ? 1 : 0), 0);
  const hasQuery = query.trim() !== '';
  const allVisibleSelected = visibleTargets.length > 0 && selectedVisible === visibleTargets.length;
  const updateTargets = (fn: (targets: string[]) => string[]) => {
    if (expanded === null) return;
    setGroups((rows) => rows.map((row, i) => i === expanded ? { ...row, targets: fn(row.targets) } : row));
  };
  const updateVisible = (select: boolean) => updateTargets((targets) => [...updateVisibleSelection(new Set(targets), visibleTargets, select)]);
  const targetLabel = (target: string) => {
    const c = candidateByTarget.get(target);
    return c ? `${c.providerName} · ${c.modelId}` : target;
  };
  function addGroup() {
    setGroups((rows) => { setExpanded(rows.length); return [...rows, { key: '', targets: [] }]; });
  }
  function removeTarget(index: number, target: string) {
    setGroups((rows) => rows.map((row, i) => i === index ? { ...row, targets: row.targets.filter((t) => t !== target) } : row));
  }
  return (
    <section className="card aliases-card alias-groups-card">
      <div className="card-header">
        <div><div className="card-title">模型别名组 <span className="badge violet">多对一</span> <span className="badge">可选</span></div><div className="card-sub">把多个不同名字的上游模型合并到你自己的别名下，例如组名「DeepSeek」可关联多个服务商的模型。客户端请求「DeepSeek」时按服务商优先级依次路由，失败自动切换到组内下一家。</div></div>
        <button type="button" className="btn btn-primary btn-sm" onClick={addGroup}><Icon name="plus" size={13} />新建别名组</button>
      </div>
      {groups.length === 0 ? <div className="alias-empty-hint">还没有别名组。点击「新建别名组」，起一个自己记得住的名字，然后在可用模型里搜索并勾选一个或多个上游模型。</div>
        : <div className="alias-group-list">{groups.map((group, index) => {
          const open = expanded === index;
          const missing = group.targets.filter((target) => !candidateByTarget.has(target));
          return <article className={`alias-group-card${open ? ' open' : ''}`} key={index}>
            <div className="alias-group-head">
              <div className="alias-name-field"><label htmlFor={`aliasGroupName${index}`}>别名组名称</label><input id={`aliasGroupName${index}`} className="input" data-alias-key value={group.key} placeholder="例如 DeepSeek" onChange={(e) => setGroups((rows) => rows.map((row, i) => i === index ? { ...row, key: e.target.value } : row))} autoComplete="off" spellCheck={false} /></div>
              <div className="alias-group-actions"><span className="badge info"><b>{fmtInt(group.targets.length)}</b> 个关联模型</span><button type="button" className="btn btn-sm" onClick={() => setExpanded(open ? null : index)}>{open ? '收起选择器' : group.targets.length ? '修改关联模型' : '选择模型'}</button><button type="button" className="btn btn-sm btn-danger-soft" onClick={() => { setGroups((rows) => rows.filter((_, i) => i !== index).map((row) => ({ ...row }))); setExpanded(null); }}>删除组</button></div>
            </div>
            <div className="alias-selected-models">
              {group.targets.length === 0 ? <span className="alias-select-placeholder">还没有关联模型。点击「选择模型」搜索并勾选，可一次选择多个。</span> : group.targets.map((target) => {
                const c = candidateByTarget.get(target);
                return <span className={`alias-target-chip${c ? '' : ' missing'}`} key={target} title={target}><span className="alias-chip-provider">{c?.providerName || '未找到'}</span><span className="alias-chip-model">{c?.modelId || target}</span><button type="button" aria-label={`移除 ${target}`} onClick={() => removeTarget(index, target)}>×</button></span>;
              })}
              {missing.length > 0 && <span className="alias-missing-hint">有 {missing.length} 个关联模型未在当前可用模型中找到，请确认对应服务商和模型仍然启用。</span>}
            </div>
            {open && <div className="alias-picker">
              <div className="alias-picker-tools">
                <div className="model-dir-search alias-picker-search"><Icon name="search" size={14} /><input className="input" aria-label="搜索可关联的模型" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索模型 ID、显示名称或服务商…" autoComplete="off" spellCheck={false} /></div>
                <span className="alias-picker-visible">当前显示 <b>{fmtInt(filtered.length)}</b> 个 · 已选 <b>{fmtInt(selectedVisible)}</b> 个</span>
                <button type="button" className="btn btn-sm" disabled={filtered.length === 0 || allVisibleSelected} onClick={() => updateVisible(true)}>{hasQuery ? '全选当前' : '全选全部'}</button>
                <button type="button" className="btn btn-sm" disabled={selectedVisible === 0} onClick={() => updateVisible(false)}>{hasQuery ? '取消当前' : '取消全选'}</button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setExpanded(null)}>完成选择</button>
              </div>
              {hasQuery && <div className="alias-picker-note">搜索和批量操作只作用于当前显示结果，之前在其他搜索结果中选中的模型会保留。</div>}
              <div className="alias-candidate-list" role="group" aria-label="可关联的上游模型">
                {filtered.length === 0 ? <div className="alias-no-models">{candidates.length === 0 ? '当前没有可用于别名组的已启用模型，请先在服务商中启用模型。' : '没有匹配搜索条件的模型，请换一个关键词。'}</div> : filtered.map((c) => <label key={c.target} className={`alias-candidate-row${activeTargets.includes(c.target) ? ' selected' : ''}`}>
                  <input type="checkbox" checked={activeTargets.includes(c.target)} onChange={(e) => updateTargets((targets) => [...updateVisibleSelection(new Set(targets), [c.target], e.target.checked)])} />
                  <span className="alias-candidate-main"><span className="alias-candidate-model">{c.modelId}</span><span className="alias-candidate-name">{c.displayName && c.displayName !== c.modelId ? c.displayName : c.target}</span></span>
                  <span className="alias-candidate-provider">{c.providerName}</span>
                  {c.reasoning && <span className="model-mini-badge reasoning">推理</span>}{c.toolCall && <span className="model-mini-badge tool">工具</span>}
                </label>)}
              </div>
            </div>}
          </article>;
        })}</div>}
      <div className="alias-save-row"><span className="alias-save-hint">保存后立即热加载，不需要重启网关。别名组会出现在「模型列表」和客户端 `/v1/models` 中。</span><button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={onSave}>{saving ? '保存中…' : '保存别名组'}</button></div>
    </section>
  );
}
