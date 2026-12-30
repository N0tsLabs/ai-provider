import { useEffect, useState } from 'react';
import { api } from '../api';
import { CopyButton } from './CopyButton';
import { useToast } from './Toast';
import { maskGatewayKey } from '../utils';

export function AccessEssentials({ clientKeys, onKeysChange, providers = [] }: { clientKeys: string[]; onKeysChange: (keys: string[]) => void; providers?: any[] }) {
  const { toast } = useToast();
  const origin = window.location.origin;
  const primaryKey = clientKeys[0] || '';
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(primaryKey);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (!editing) setDraft(primaryKey); }, [primaryKey, editing]);
  async function save() {
    if (busy) return;
    setError(''); setBusy(true);
    try {
      const result = await api('/admin/api/client-key', { method: 'PUT', body: { key: draft } });
      const keys = result.clientKeys || [draft.trim()];
      onKeysChange(keys); setEditing(false); setShow(false); setDraft(keys[0] || '');
      toast('网关 API Key 已更新，旧密钥立即失效', 'ok', 3000);
    } catch (e) {
      setError((e as Error).message || '修改网关 Key 失败');
    } finally { setBusy(false); }
  }
  return (
    <div className="access-stack">
      <div className="access-top-grid">
        <section className="card access-essentials" id="accessEssentials">
          <div className="card-header"><div><div className="card-title">接口地址</div><div className="card-sub">OpenAI 客户端用 <code>/v1</code>；Claude / Anthropic 用根地址，不要追加 <code>/v1</code>。</div></div></div>
          <div className="access-address-grid">
            <div className="access-main-item openai"><div className="access-main-label"><span className="proto-badge">OpenAI</span> OpenAI 兼容地址</div><div className="access-copy-line"><code>{origin}/v1</code><CopyButton value={`${origin}/v1`} label="OpenAI 地址" /></div></div>
            <div className="access-main-item claude"><div className="access-main-label"><span className="proto-badge claude">Claude</span> Claude / Anthropic 地址</div><div className="access-copy-line"><code>{origin}</code><CopyButton value={origin} label="Claude 地址" /></div></div>
          </div>
        </section>
        <section className="card access-key-card" id="gatewayApiKey">
          <div className="card-header"><div><div className="card-title">网关 API Key</div><div className="card-sub">调用以上接口时使用。可自定义；保存后旧 Key 立即失效，已连接客户端需要更新。</div></div></div>
          {!editing ? <div className="access-copy-line access-key-display"><code>{show ? primaryKey : maskGatewayKey(primaryKey)}</code><CopyButton value={primaryKey} label="网关 API Key" /><button type="button" className="btn btn-sm" onClick={() => setShow((v) => !v)}>{show ? '隐藏' : '显示'}</button><button type="button" className="btn btn-primary btn-sm" onClick={() => { setDraft(primaryKey); setError(''); setEditing(true); }}>修改 Key</button></div>
            : <div className="access-key-editor"><div className="access-key-input-row"><input className="input mono" aria-label="新网关 API Key" type={show ? 'text' : 'password'} value={draft} onChange={(e) => { setDraft(e.target.value); if (error) setError(''); }} placeholder="输入自定义 API Key（至少 8 位）" autoComplete="off" spellCheck={false} /><button type="button" className="btn btn-sm" onClick={() => setShow((v) => !v)}>{show ? '隐藏' : '显示'}</button></div><div className="access-key-actions"><span className="access-key-hint">至少 8 位；建议使用 16 位以上、自己记得住的英文字母、数字和符号组合。不支持空格、中文和换行。</span><button type="button" className="btn btn-sm" disabled={busy} onClick={() => { setEditing(false); setError(''); setDraft(primaryKey); }}>取消</button><button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存新 Key'}</button></div>{error && <div className="form-error" role="alert">{error}</div>}</div>}
        </section>
      </div>
      <section className="card access-provider-card" id="providerDedicated">
        <div className="card-header"><div><div className="card-title">服务商专属接口</div><div className="card-sub">专属接口不受统一入口「启用模型」勾选限制，直接使用该服务商全部可用聊天模型；认证仍使用上面的网关 API Key。</div></div></div>
        {providers.length === 0 ? <div className="empty-state"><div className="empty-icon">◇</div><strong>还没有配置服务商</strong><p>添加服务商后，这里会自动显示每个服务商的专属接口。</p><button type="button" className="btn btn-primary btn-sm" onClick={() => { location.hash = 'config'; }}>去配置服务商 →</button></div>
          : <div className="provider-link-grid">{providers.map((p) => <div className="provider-link-card" key={p.id}><div className="provider-link-head"><span className="provider-link-name">{p.name || p.id}</span><span className="provider-link-id">{p.id}</span><span className="provider-link-models" title="该专属接口可用的聊天模型数量；不受统一入口启用模型勾选限制">{p.modelsAvailable ?? p.modelsEnabled ?? 0} 个模型</span>{p.ready ? <span className="badge success dot" style={{ marginLeft: 'auto' }}>就绪</span> : <span className="badge warn dot" style={{ marginLeft: 'auto' }}>未就绪</span>}</div><div className="provider-link-row"><small>OpenAI 兼容地址</small><div className="code-copy-row"><span className="code-pill">{origin}/p/{encodeURIComponent(p.id)}/v1</span><CopyButton value={`${origin}/p/${encodeURIComponent(p.id)}/v1`} label={`${p.name || p.id} 专属 OpenAI 地址`} /></div></div><div className="provider-link-row"><small>Claude / Anthropic 地址</small><div className="code-copy-row"><span className="code-pill">{origin}/p/{encodeURIComponent(p.id)}</span><CopyButton value={`${origin}/p/${encodeURIComponent(p.id)}`} label={`${p.name || p.id} 专属 Claude 地址`} /></div></div></div>)}</div>}
      </section>
    </div>
  );
}
