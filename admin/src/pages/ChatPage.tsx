import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../api';
import { Combobox } from '../components/Combobox';
import { CopyButton } from '../components/CopyButton';
import { useToast } from '../components/Toast';
import { Icon } from '../icons';

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  model?: string;
  error?: boolean;
  latencyMs?: number;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  stopped?: boolean;
}
const SUGGESTIONS = ['现在几点了？', '用三句话解释什么是 REST API', '帮我写一个 JavaScript 防抖函数', '给一段慢 SQL 的排查思路'];
const MODEL_STORAGE_KEY = 'ai_gateway_playground_model';

export function ChatPage() {
  const { toast } = useToast();
  const [models, setModels] = useState<any[]>([]);
  const [modelsError, setModelsError] = useState('');
  const [loadingModels, setLoadingModels] = useState(true);
  const [model, setModel] = useState(() => localStorage.getItem(MODEL_STORAGE_KEY) || '');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const clientKeyRef = useRef('');
  const options = useMemo(() => models.map((m) => ({ value: m.id, label: m.id, hint: `${m.owned_by || ''}${m.reasoning ? ' · 推理' : ''}${m.tool_call ? ' · 工具' : ''}` })), [models]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const access = await api('/admin/api/access-info');
        const key = access.clientKeys?.[0];
        if (!key) throw new Error('配置中没有可用的客户端密钥');
        clientKeyRef.current = key;
        const res = await fetch('/v1/models', { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, cache: 'no-store' });
        if (!res.ok) throw new Error(`读取模型列表失败（HTTP ${res.status}）`);
        const data = await res.json();
        const list = Array.isArray(data.data) ? data.data : [];
        if (cancelled) return;
        setModels(list);
        setModel((current) => {
          if (current && list.some((m: any) => m.id === current)) return current;
          return list[0]?.id || '';
        });
      } catch (e) { if (!cancelled) setModelsError((e as Error).message); }
      finally { if (!cancelled) setLoadingModels(false); }
    })();
    return () => { cancelled = true; abortRef.current?.abort(); };
  }, []);
  useEffect(() => { if (model) localStorage.setItem(MODEL_STORAGE_KEY, model); }, [model]);
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); }, [messages]);
  function clearChat() {
    abortRef.current?.abort();
    setMessages([]); setStreaming(false); setInput('');
    setTimeout(() => textareaRef.current?.focus(), 0);
  }
  async function send(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    if (!text || streaming) return;
    if (!model.trim()) { toast('请先选择一个模型', 'err', 2600); return; }
    if (!clientKeyRef.current) { toast(modelsError || '客户端密钥未就绪', 'err', 3000); return; }
    const userMessage: ChatMessage = { role: 'user', content: text };
    const history = [...messages.filter((m) => !m.error), userMessage];
    const assistantIndex = history.length;
    const started = performance.now();
    setMessages([...history, { role: 'assistant', model, content: '' }]);
    setInput(''); setStreaming(true);
    const controller = new AbortController(); abortRef.current = controller;
    let content = '', reasoning = '', usage: ChatMessage['usage'] = undefined;
    const patch = (changes: Partial<ChatMessage>) => setMessages((prev) => prev.map((m, i) => i === assistantIndex ? { ...m, ...changes } : m));
    try {
      const response = await fetch('/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${clientKeyRef.current}`, Accept: 'text/event-stream' },
        body: JSON.stringify({ model: model.trim(), messages: history.map((m) => ({ role: m.role, content: m.content })), stream: true, stream_options: { include_usage: true } }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const raw = await response.text();
        let message = `HTTP ${response.status}`;
        try { const err = JSON.parse(raw)?.error; message = typeof err === 'string' ? err : err?.message || err?.code || message; } catch { /* non json */ }
        patch({ content: message, error: true, latencyMs: performance.now() - started });
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const consume = (frame: string) => {
        const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
        if (!data || data === '[DONE]') return;
        let parsed: any;
        try { parsed = JSON.parse(data); } catch { return; }
        if (parsed.error) { patch({ content: parsed.error.message || parsed.error.code || '上游流式错误', error: true }); return; }
        const delta = parsed.choices?.[0]?.delta;
        if (delta) {
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) { reasoning += delta.reasoning_content; patch({ reasoning }); }
          if (typeof delta.content === 'string' && delta.content) { content += delta.content; patch({ content }); }
          if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0 && !content && !reasoning) {
            // Playground sends plain conversation history; show a hint when a
            // model still decides to emit a tool call without tools configured.
            patch({ content: '模型返回了工具调用（tool_calls）。对话测试页只展示普通文本回复，请重试或更换模型。', error: true });
          }
        }
        if (parsed.usage) { usage = parsed.usage; patch({ usage }); }
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          consume(frame);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) consume(buffer);
      patch({ content: content || (reasoning ? '' : '（模型没有返回文本内容）'), latencyMs: performance.now() - started, usage });
      if (content || reasoning) textareaRef.current?.focus();
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        patch({ content: content || '', reasoning: reasoning || undefined, latencyMs: performance.now() - started, stopped: true });
        toast('已停止本次回复', 'info', 1800);
      } else {
        patch({ content: `请求失败：${(e as Error).message}`, error: true, latencyMs: performance.now() - started });
      }
    } finally {
      abortRef.current = null; setStreaming(false);
    }
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
  }
  return (
    <div className="chat-page">
      <div className="card chat-toolbar">
        <div className="chat-model-picker">
          <label htmlFor="chatModelSelect">测试模型</label>
          <Combobox id="chatModelSelect" value={model} onChange={setModel} options={options} placeholder={loadingModels ? '正在读取可用模型…' : models.length ? '搜索或选择任意已启用模型…' : '还没有可用模型'} loading={loadingModels} />
        </div>
        <div className="chat-toolbar-meta">
          {location.hash === '#playground' && <button type="button" className="btn btn-sm" onClick={() => { location.hash = 'models'; }}>← 模型列表</button>}
          {modelsError ? <span className="badge danger dot">{modelsError}</span> : models.length === 0 && !loadingModels ? <span className="badge warn dot">尚未配置可用模型</span> : <span className="badge success dot">{loadingModels ? '读取模型…' : `${models.length} 个可用模型`}</span>}
          <span className="chat-hint">请求走真实网关入口并计入日志</span>
          <button type="button" className="btn btn-sm" disabled={messages.length === 0 && !input} onClick={clearChat}><Icon name="trash" size={14} />清空对话</button>
        </div>
      </div>
      <section className="card chat-card">
        <div className="chat-messages" aria-live="polite">
          {messages.length === 0 ? <div className="chat-welcome">
            <div className="chat-welcome-icon"><Icon name="chat" size={26} /></div>
            <h2>对话测试</h2>
            <p>{models.length > 0 ? '在上方选择任意已启用的模型，发送消息验证真实回复、流式输出与用量。对话会保留上下文。' : '当前没有可用的模型。先到「服务商」添加服务商并勾选模型，再回来测试。'}</p>
            {models.length > 0 && <div className="chat-suggestions">{SUGGESTIONS.map((s) => <button key={s} type="button" className="chat-suggestion" onClick={() => void send(s)}>{s}</button>)}</div>}
            {models.length === 0 && !loadingModels && <button type="button" className="btn btn-primary" onClick={() => { location.hash = 'config'; }}>去添加服务商 →</button>}
          </div> : messages.map((message, index) => message.role === 'user'
            ? <div key={index} className="chat-row user"><div className="chat-bubble user">{message.content}</div></div>
            : <div key={index} className="chat-row assistant">
              <div className="chat-avatar"><Icon name="model" size={16} /></div>
              <div className={`chat-bubble assistant${message.error ? ' error' : ''}`}>
                <div className="chat-bubble-head"><span className="chat-model-tag">{message.model || model}</span>{message.error ? <span className="badge danger">错误</span> : streaming && index === messages.length - 1 && !message.content ? <span className="badge info dot">正在思考…</span> : message.stopped ? <span className="badge warn">已停止</span> : null}</div>
                {message.reasoning && <details className="chat-reasoning" open={streaming && index === messages.length - 1 && !message.content}><summary>思考过程</summary><pre>{message.reasoning}</pre></details>}
                {message.content && <div className="chat-content">{message.content}{streaming && index === messages.length - 1 && <span className="chat-cursor" />}</div>}
                {!message.content && streaming && index === messages.length - 1 && <div className="chat-typing"><span /><span /><span /></div>}
                {message.content && !streaming && <div className="chat-bubble-foot">{message.latencyMs !== undefined && <span>{(message.latencyMs / 1000).toFixed(2)} 秒</span>}{message.usage?.total_tokens !== undefined && <span>{message.usage.prompt_tokens ?? '—'} → {message.usage.completion_tokens ?? '—'} 个令牌</span>}{!message.error && <CopyButton value={message.content} label="回复内容" />}</div>}
              </div>
            </div>)}
          <div ref={endRef} />
        </div>
        <div className="chat-composer">
          <textarea ref={textareaRef} rows={2} value={input} disabled={streaming} placeholder={models.length ? `向 ${model || '模型'} 发送消息…（按回车发送，Shift+回车换行）` : '请先配置并启用至少一个模型…'} onChange={(e) => { setInput(e.target.value); e.target.style.height = 'auto'; e.target.style.height = `${Math.min(160, e.target.scrollHeight)}px`; }} onKeyDown={onKeyDown} aria-label="对话输入" />
          {streaming
            ? <button type="button" className="btn btn-danger-soft chat-send" onClick={() => abortRef.current?.abort()}><Icon name="stop" size={15} />停止</button>
            : <button type="button" className="btn btn-primary chat-send" disabled={!input.trim() || !model || loadingModels} onClick={() => void send()}><Icon name="send" size={15} />发送</button>}
        </div>
        <div className="chat-footnote">测试页使用统一入口 <code>/v1/chat/completions</code> · 流式回复 · 历史消息只保存在当前页面内存中，刷新即清空</div>
      </section>
    </div>
  );
}
