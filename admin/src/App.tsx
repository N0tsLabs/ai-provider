import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ADMIN_STORAGE_KEY, api } from './api';
import { Icon, NavIcon, type IconName } from './icons';
import { ToastProvider, useToast } from './components/Toast';
import { OverviewPage } from './pages/OverviewPage';
import { AccessPage } from './pages/AccessPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { LogsPage } from './pages/LogsPage';
import { ConfigPage } from './pages/ConfigPage';
import { ChatPage } from './pages/ChatPage';
import { ThemeProvider, useTheme } from './theme';
import { fmtInt } from './utils';

type Route = 'overview' | 'playground' | 'access' | 'analytics' | 'logs' | 'config';
const META: Record<Route, { title: string; eyebrow: string }> = {
  overview: { title: '总览', eyebrow: '个人控制室 · 数据总览' },
  playground: { title: '对话测试', eyebrow: '个人控制室 · 对话测试' },
  access: { title: '接入地址', eyebrow: '个人控制室 · 接入地址' },
  analytics: { title: '用量分析', eyebrow: '个人控制室 · 用量分析' },
  logs: { title: '请求日志', eyebrow: '个人控制室 · 请求账本' },
  config: { title: '服务商与模型', eyebrow: '个人控制室 · 服务商与模型' },
};
const NAV: Array<{ route: Route; label: string; icon: IconName }> = [
  { route: 'overview', label: '总览', icon: 'requests' },
  { route: 'playground', label: '对话测试', icon: 'chat' },
  { route: 'access', label: '接入地址', icon: 'link' },
  { route: 'analytics', label: '用量分析', icon: 'trend' },
  { route: 'logs', label: '请求日志', icon: 'github' },
  { route: 'config', label: '服务商与模型', icon: 'shield' },
];
function readRoute(): Route {
  const raw = location.hash.replace(/^#/, '');
  return raw in META ? raw as Route : 'overview';
}
function TooltipLayer() {
  const tipRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tip = tipRef.current!;
    let owner = '';
    const move = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target.closest('[data-tip]') : null;
      if (!target) { tip.hidden = true; return; }
      const html = target.getAttribute('data-tip') || '';
      if (!html) { tip.hidden = true; return; }
      if (owner !== html) { tip.innerHTML = html; owner = html; }
      tip.hidden = false;
      const rect = tip.getBoundingClientRect();
      let x = event.clientX + 15, y = event.clientY + 17;
      if (x + rect.width > window.innerWidth - 10) x = event.clientX - rect.width - 12;
      if (y + rect.height > window.innerHeight - 10) y = event.clientY - rect.height - 12;
      tip.style.left = `${Math.max(8, x)}px`; tip.style.top = `${Math.max(8, y)}px`;
    };
    const hide = () => { tip.hidden = true; };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseleave', hide);
    window.addEventListener('scroll', hide, { passive: true });
    return () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseleave', hide); window.removeEventListener('scroll', hide); };
  }, []);
  return <div id="tooltip" className="tooltip" ref={tipRef} hidden />;
}

function Shell() {
  const { toast } = useToast();
  const { theme, toggleTheme } = useTheme();
  const [key, setKey] = useState(() => sessionStorage.getItem(ADMIN_STORAGE_KEY) || '');
  const [route, setRoute] = useState<Route>(readRoute);
  const [overview, setOverview] = useState<any>(null);
  const [tick, setTick] = useState(0);
  const [loginError, setLoginError] = useState('');
  const [busy, setBusy] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const loginBusy = useRef(false);
  const loadOverview = useCallback(async () => {
    try { setOverview(await api('/admin/api/overview')); } catch (e) { if ((e as any).status !== 401) toast((e as Error).message, 'err'); }
  }, [toast]);
  useEffect(() => {
    const unauthorized = () => { setKey(''); setOverview(null); setLoginError('管理密钥失效或已变更，请重新输入。'); };
    window.addEventListener('gateway-unauthorized', unauthorized);
    return () => window.removeEventListener('gateway-unauthorized', unauthorized);
  }, []);
  useEffect(() => {
    const onHash = () => { setRoute(readRoute()); setSidebarOpen(false); window.scrollTo({ top: 0 }); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => { if (key) void loadOverview(); }, [key, tick, loadOverview]);
  useEffect(() => { document.title = `${META[route].title} · AI 控制室`; }, [route]);
  useEffect(() => { if (!key) setTimeout(() => keyInput.current?.focus(), 80); }, [key]);
  const navigate = (next: Route) => { if (next === route) void refresh(); else location.hash = next; setSidebarOpen(false); };
  const refresh = async () => {
    if (!key || busy) { if (!key) setLoginError(''); return; }
    setBusy(true);
    try { setTick((v) => v + 1); toast('当前页面已刷新', 'ok', 1500); } finally { setBusy(false); }
  };
  async function login(event: FormEvent) {
    event.preventDefault();
    const value = keyInput.current?.value.trim() || '';
    if (!value || loginBusy.current) return;
    loginBusy.current = true; setLoginError('');
    try {
      await api('/admin/api/overview', { keyOverride: value });
      sessionStorage.setItem(ADMIN_STORAGE_KEY, value);
      setKey(value); if (keyInput.current) keyInput.current.value = ''; setShowKey(false); toast('已解锁个人控制室', 'ok', 2200);
    } catch (e) {
      setLoginError((e as Error).message || '认证失败'); sessionStorage.removeItem(ADMIN_STORAGE_KEY);
    } finally { loginBusy.current = false; }
  }
  function logout() { sessionStorage.removeItem(ADMIN_STORAGE_KEY); setKey(''); setOverview(null); setLoginError('已锁定。输入管理密钥以继续。'); }
  const catalog = overview?.catalog;
  const stale = catalog ? catalog.stale || catalog.fetchedAtMs === 0 : false;
  const catalogTitle = catalog ? (stale ? '目录可能过期' : '目录已同步') : '目录状态';
  const catSub = catalog ? `${catalog.source === 'models.dev-v2' ? 'models.dev v2' : catalog.source === 'models.dev-v1' ? 'models.dev v1' : '目录不可用'} · ${fmtInt(catalog.modelCount)} 模型` : '正在读取快照…';
  const pillTip = catalog ? `<div class="cal-tip"><strong>${catalog.source}</strong><span>${fmtInt(catalog.providerCount)} 个服务商 · ${fmtInt(catalog.modelCount)} 个模型</span><span>上次成功获取：${catalog.fetchedAt || '尚未成功'}</span>${catalog.lastError ? `<span style="color:#f5b6bf">${catalog.lastError}</span>` : ''}</div>` : '';
  const page = route === 'overview' ? <OverviewPage tick={tick} onOverview={setOverview} />
    : route === 'playground' ? <ChatPage />
    : route === 'access' ? <AccessPage tick={tick} onOverview={setOverview} />
    : route === 'analytics' ? <AnalyticsPage tick={tick} />
      : route === 'logs' ? <LogsPage tick={tick} />
        : <ConfigPage tick={tick} />;
  return (
    <>
      <div className="ambient ambient-a" /><div className="ambient ambient-b" />
      <div className="app-shell">
        <aside className={`sidebar${sidebarOpen ? ' open' : ''}`}>
          <div className="brand">
            <div className="brand-mark" aria-hidden="true"><svg viewBox="0 0 64 64"><path d="M32 9 52 20.5v23L32 55 12 43.5v-23z" fill="none" stroke="currentColor" strokeWidth="3.2" /><circle cx="32" cy="32" r="6" fill="currentColor" /><path d="M32 19v7M32 38v7M20 25l6 3.5M38 35.5l6 3.5M44 25l-6 3.5M26 35.5l-6 3.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" /></svg></div>
            <div className="brand-text"><span className="brand-title">AI 控制室</span><span className="brand-sub">个人 AI 网关</span></div>
            <button className="icon-btn sidebar-close" aria-label="关闭菜单" onClick={() => setSidebarOpen(false)}>✕</button>
          </div>
          <nav className="nav" aria-label="主导航">
            {NAV.map((item) => <button key={item.route} className={`nav-item${route === item.route ? ' active' : ''}`} onClick={() => navigate(item.route)}><NavIcon name={item.icon} /><span>{item.label}</span></button>)}
          </nav>
          <div className="sidebar-foot">
            <div className="side-status"><span className={`status-dot${catalog ? stale ? ' warn' : '' : ' muted'}`} /><div><div className="side-status-title">{catalogTitle}</div><div className="side-status-sub">{catSub}</div></div></div>
            <div className="side-foot-note">个人自用 · 单进程 · 本地数据库</div>
          </div>
        </aside>
        <div className={`sidebar-scrim${sidebarOpen ? ' show' : ''}`} onClick={() => setSidebarOpen(false)} />
        <main className="main">
          <header className="topbar">
            <div className="topbar-left"><button className="icon-btn menu-btn" aria-label="打开菜单" onClick={() => setSidebarOpen(true)}><svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg></button><div><div className="eyebrow">{META[route].eyebrow}</div><h1>{META[route].title}</h1></div></div>
            <div className="topbar-actions">
              <div className={`catalog-pill${stale ? ' warn' : ''}`} data-tip={pillTip}><span className={`status-dot${stale ? ' warn' : ''}`} /><span>{catalogTitle}</span></div>
              <button type="button" className="btn btn-ghost theme-toggle" onClick={toggleTheme} title={theme === 'dark' ? '切换到浅色主题' : '切换到 VS Code 深色主题'} aria-label="切换主题"><Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} /><span>{theme === 'dark' ? '浅色' : '深色'}</span></button>
              <button className={`btn btn-ghost${busy ? ' spin' : ''}`} disabled={busy} onClick={() => void refresh()}><Icon name="refresh" size={15} /><span>刷新</span></button>
              <button className="avatar-btn" title="清除本会话的管理密钥" onClick={logout}>◈</button>
            </div>
          </header>
          <div id="view" className="view" aria-live="polite">{key ? <div key={`${route}-${tick}`} className="page-enter">{page}</div> : null}</div>
        </main>
      </div>
      <div className={`overlay login-overlay${key ? '' : ' show-login'}`} hidden={!!key}>
        <form className="login-card" onSubmit={login}>
          <div className="login-logo"><svg viewBox="0 0 64 64"><path d="M32 9 52 20.5v23L32 55 12 43.5v-23z" fill="none" stroke="currentColor" strokeWidth="3.2" /><circle cx="32" cy="32" r="6" fill="currentColor" /><path d="M32 19v7M32 38v7M20 25l6 3.5M38 35.5l6 3.5M44 25l-6 3.5M26 35.5l-6 3.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" /></svg></div>
          <div className="eyebrow">个人 AI 网关</div><h2>进入你的控制室</h2>
          <p className="muted">输入配置中的 <code>gateway.admin_key</code>。密钥只保存在本标签页的会话存储中，不会写入浏览器持久存储，也不会发送给第三方。</p>
          <label className="field-label" htmlFor="adminKeyInput">管理密钥</label>
          <div className="key-input-wrap"><input id="adminKeyInput" ref={keyInput} type={showKey ? 'text' : 'password'} autoComplete="current-password" placeholder="请输入管理密钥" required /><button type="button" className="icon-btn" onClick={() => setShowKey((v) => !v)} aria-label="显示或隐藏密钥">◉</button></div>
          {loginError && <div className="form-error">{loginError}</div>}
          <button className="btn btn-primary btn-block" type="submit">解锁面板 <span aria-hidden="true">→</span></button>
          <div className="login-foot">只连接你自己的网关 · 不保存提示词与补全正文</div>
        </form>
      </div>
      <TooltipLayer />
    </>
  );
}
export function App() { return <ThemeProvider><ToastProvider><Shell /></ToastProvider></ThemeProvider>; }
