import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ADMIN_STORAGE_KEY, api } from './api';
import { Icon, NavIcon, type IconName } from './icons';
import { ToastProvider, useToast } from './components/Toast';
import { OverviewPage } from './pages/OverviewPage';
import { AccessPage } from './pages/AccessPage';
import { ModelsPage } from './pages/ModelsPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { LogsPage } from './pages/LogsPage';
import { ConfigPage } from './pages/ConfigPage';
import { ChatPage } from './pages/ChatPage';
import { ThemeProvider, useTheme } from './theme';
import { fmtInt } from './utils';

type Route = 'overview' | 'models' | 'playground' | 'access' | 'analytics' | 'logs' | 'config';
interface AuthState {
  loading: boolean;
  initialized: boolean;
  method: 'password' | null;
  setupRequired?: boolean;
  minPasswordLength?: number;
  maxPasswordLength?: number;
}
const META: Record<Route, { title: string; eyebrow: string }> = {
  overview: { title: '总览', eyebrow: '个人控制室 · 数据总览' },
  models: { title: '模型列表', eyebrow: '个人控制室 · 模型列表' },
  playground: { title: '对话测试', eyebrow: '个人控制室 · 对话测试' },
  access: { title: '接入地址', eyebrow: '个人控制室 · 接入地址' },
  analytics: { title: '用量分析', eyebrow: '个人控制室 · 用量分析' },
  logs: { title: '请求日志', eyebrow: '个人控制室 · 请求账本' },
  config: { title: '服务商', eyebrow: '个人控制室 · 服务商' },
};
const NAV: Array<{ route: Route; label: string; icon: IconName }> = [
  { route: 'overview', label: '总览', icon: 'requests' },
  { route: 'models', label: '模型列表', icon: 'model' },
  { route: 'playground', label: '对话测试', icon: 'chat' },
  { route: 'config', label: '服务商', icon: 'shield' },
  { route: 'analytics', label: '用量分析', icon: 'trend' },
  { route: 'logs', label: '请求日志', icon: 'github' },
  { route: 'access', label: '接入地址', icon: 'link' },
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
  const [auth, setAuth] = useState<AuthState>({ loading: true, initialized: false, method: null });
  const [setupError, setSetupError] = useState('');
  const [setupBusy, setSetupBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const confirmInput = useRef<HTMLInputElement>(null);
  const loginBusy = useRef(false);
  const loadOverview = useCallback(async () => {
    try {
      const data = await api('/admin/api/overview');
      setOverview(data);
      // A fresh installation starts with no providers. Send the user directly
      // to provider setup instead of showing an empty dashboard.
      if (data?.providers?.configured === 0 && (!location.hash || location.hash === '#overview')) {
        location.hash = 'config';
      }
    } catch (e) {
      if ((e as any).status !== 401) toast((e as Error).message, 'err');
    }
  }, [toast]);
  useEffect(() => {
    let cancelled = false;
    api<AuthState>('/admin/api/auth/status').then((status) => {
      if (cancelled) return;
      setAuth({ ...status, loading: false });
      if (!status.initialized) {
        setKey('');
        sessionStorage.removeItem(ADMIN_STORAGE_KEY);
      }
    }).catch((error) => {
      if (cancelled) return;
      // Keep the login form visible so the error can be shown to the user.
      setAuth({ loading: false, initialized: true, method: 'password' });
      setLoginError((error as Error).message || '无法读取网关初始化状态');
    });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    const unauthorized = () => { setKey(''); setOverview(null); setLoginError('管理员密码无效，会话已失效，请重新输入。'); };
    window.addEventListener('gateway-unauthorized', unauthorized);
    return () => window.removeEventListener('gateway-unauthorized', unauthorized);
  }, []);
  useEffect(() => {
    const onHash = () => { setRoute(readRoute()); setSidebarOpen(false); window.scrollTo({ top: 0 }); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => { if (key && auth.initialized && !auth.loading) void loadOverview(); }, [key, tick, loadOverview, auth.initialized, auth.loading]);
  useEffect(() => { document.title = `${META[route].title} · AI 控制室`; }, [route]);
  useEffect(() => {
    if (auth.loading) return;
    const timer = window.setTimeout(() => keyInput.current?.focus(), 80);
    return () => window.clearTimeout(timer);
  }, [key, auth.loading, auth.initialized]);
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
  async function setupAdmin(event: FormEvent) {
    event.preventDefault();
    const password = keyInput.current?.value.trim() || '';
    const confirmation = confirmInput.current?.value.trim() || '';
    if (setupBusy) return;
    setSetupError('');
    const minLength = auth.minPasswordLength ?? 8;
    if (password.length < minLength) { setSetupError(`管理员密码至少需要 ${minLength} 位。`); return; }
    if (password !== confirmation) { setSetupError('两次输入的密码不一致，请重新确认。'); return; }
    setSetupBusy(true);
    try {
      await api('/admin/api/auth/setup', { method: 'POST', body: { password }, keyOverride: '' });
      sessionStorage.setItem(ADMIN_STORAGE_KEY, password);
      setAuth({ loading: false, initialized: true, method: 'password', setupRequired: false, minPasswordLength: minLength, maxPasswordLength: auth.maxPasswordLength });
      setKey(password);
      if (keyInput.current) keyInput.current.value = '';
      if (confirmInput.current) confirmInput.current.value = '';
      setShowKey(false);
      setLoginError('');
      setSetupError('');
      toast('管理员密码已设置，已进入控制室', 'ok', 2600);
    } catch (error) {
      setSetupError((error as Error).message || '设置管理员密码失败');
    } finally { setSetupBusy(false); }
  }
  function logout() {
    sessionStorage.removeItem(ADMIN_STORAGE_KEY);
    setKey('');
    setOverview(null);
    setLoginError('已锁定。请输入管理员密码以继续。');
  }
  const catalog = overview?.catalog;
  const stale = catalog ? catalog.stale || catalog.fetchedAtMs === 0 : false;
  const catalogTitle = catalog ? (stale ? '目录可能过期' : '目录已同步') : '目录状态';
  const catSub = catalog ? `${catalog.source === 'models.dev-v2' ? 'models.dev v2' : catalog.source === 'models.dev-v1' ? 'models.dev v1' : '目录不可用'} · ${fmtInt(catalog.modelCount)} 模型` : '正在读取快照…';
  const pillTip = catalog ? `<div class="cal-tip"><strong>${catalog.source}</strong><span>${fmtInt(catalog.providerCount)} 个服务商 · ${fmtInt(catalog.modelCount)} 个模型</span><span>上次成功获取：${catalog.fetchedAt || '尚未成功'}</span>${catalog.lastError ? `<span style="color:#f5b6bf">${catalog.lastError}</span>` : ''}</div>` : '';
  const page = route === 'overview' ? <OverviewPage tick={tick} onOverview={setOverview} />
    : route === 'models' ? <ModelsPage tick={tick} />
    : route === 'playground' ? <ChatPage />
    : route === 'access' ? <AccessPage tick={tick} onOverview={setOverview} />
    : route === 'analytics' ? <AnalyticsPage tick={tick} />
      : route === 'logs' ? <LogsPage tick={tick} />
        : <ConfigPage tick={tick} />;
  const loggedIn = !!key && auth.initialized && !auth.loading;
  const showLoginOverlay = !loggedIn;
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
              <button className="avatar-btn" title="清除本会话的管理员登录状态" onClick={logout}>◈</button>
            </div>
          </header>
          <div id="view" className="view" aria-live="polite">{loggedIn ? <div key={`${route}-${tick}`} className="page-enter">{page}</div> : null}</div>
        </main>
      </div>
      <div className={`overlay login-overlay${showLoginOverlay ? ' show-login' : ''}`} hidden={!showLoginOverlay}>
        <div className="login-card">
          <div className="login-logo"><svg viewBox="0 0 64 64"><path d="M32 9 52 20.5v23L32 55 12 43.5v-23z" fill="none" stroke="currentColor" strokeWidth="3.2" /><circle cx="32" cy="32" r="6" fill="currentColor" /><path d="M32 19v7M32 38v7M20 25l6 3.5M38 35.5l6 3.5M44 25l-6 3.5M26 35.5l-6 3.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" /></svg></div>
          {auth.loading ? (
            <div className="login-loading"><span className="combobox-spinner" aria-label="读取中" /><span>正在检查网关初始化状态…</span></div>
          ) : !auth.initialized ? (
            <form onSubmit={setupAdmin}>
              <div className="eyebrow">首次使用 · 初始化</div><h2>设置管理员密码</h2>
              <p className="muted">这是你第一次打开管理面板。请设置一个只有你知道的管理员密码，以后进入控制室都使用这个密码。</p>
              <label className="field-label" htmlFor="adminSetupPassword">管理员密码</label>
              <div className="key-input-wrap"><input id="adminSetupPassword" ref={keyInput} type={showKey ? 'text' : 'password'} autoComplete="new-password" placeholder={`至少 ${auth.minPasswordLength ?? 8} 位，建议包含字母、数字和符号`} minLength={auth.minPasswordLength ?? 8} maxLength={auth.maxPasswordLength ?? 256} required onChange={() => { if (setupError) setSetupError(''); }} /><button type="button" className="icon-btn" onClick={() => setShowKey((v) => !v)} aria-label="显示或隐藏密码">◉</button></div>
              <label className="field-label" htmlFor="adminSetupConfirm">确认密码</label>
              <div className="key-input-wrap"><input id="adminSetupConfirm" ref={confirmInput} type={showKey ? 'text' : 'password'} autoComplete="new-password" placeholder="请再次输入管理员密码" minLength={auth.minPasswordLength ?? 8} maxLength={auth.maxPasswordLength ?? 256} required onChange={() => { if (setupError) setSetupError(''); }} /><button type="button" className="icon-btn" onClick={() => setShowKey((v) => !v)} aria-label="显示或隐藏密码">◉</button></div>
              {setupError && <div className="form-error" role="alert">{setupError}</div>}
              <button className="btn btn-primary btn-block" type="submit" disabled={setupBusy}>{setupBusy ? '正在保存密码…' : '保存密码并进入'} {!setupBusy && <span aria-hidden="true">→</span>}</button>
              <div className="login-foot">密码只以加盐哈希保存在本机数据库中，之后凭这个密码登录</div>
            </form>
          ) : (
            <form onSubmit={login}>
              <div className="eyebrow">个人 AI 网关</div><h2>进入你的控制室</h2>
              <p className="muted">请输入你第一次打开面板时设置的管理员密码。登录状态只保存在当前标签页的会话存储中，关闭标签页后需要重新输入。</p>
              <label className="field-label" htmlFor="adminKeyInput">管理员密码</label>
              <div className="key-input-wrap"><input id="adminKeyInput" ref={keyInput} type={showKey ? 'text' : 'password'} autoComplete="current-password" placeholder="请输入管理员密码" required /><button type="button" className="icon-btn" onClick={() => setShowKey((v) => !v)} aria-label="显示或隐藏密码">◉</button></div>
              {loginError && <div className="form-error" role="alert">{loginError}</div>}
              <button className="btn btn-primary btn-block" type="submit">解锁面板 <span aria-hidden="true">→</span></button>
              <div className="login-foot">只连接你自己的网关 · 不保存提示词与补全正文</div>
            </form>
          )}
        </div>
      </div>
      <TooltipLayer />
    </>
  );
}
export function App() { return <ThemeProvider><ToastProvider><Shell /></ToastProvider></ThemeProvider>; }
