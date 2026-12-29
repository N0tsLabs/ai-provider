import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { parseConfigText, SECRET_SENTINEL } from '../src/config/config.js';
import { buildRouter } from '../src/providers/router.js';
import { QuotaService, type QuotaCard, type QuotaWindow } from '../src/quota/quota.js';
import { GatewayDatabase } from '../src/storage/database.js';
import type { CatalogSnapshot, ParsedConfig } from '../src/types.js';

let quotaServer: http.Server;
let quotaBase = '';
const failPaths = new Set<string>();
const quotaRequests: Array<{ path: string; url: string; method: string; headers: http.IncomingHttpHeaders; body: string }> = [];
let config: ParsedConfig;
let db: GatewayDatabase;
let service: QuotaService;
let cards: QuotaCard[];

const future = '2027-01-01T00:00:00.000Z';
const fixtures: Record<string, unknown> = {
  '/opencode': { usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-22T06:00:00.000Z' },
    weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-28T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 50, resetsAt: future },
  } },
  '/anthropic': {
    five_hour: { utilization: 22.5, resets_at: '2026-12-22T06:00:00.000Z' },
    seven_day: { utilization: 51, resets_at: '2026-12-28T00:00:00.000Z' },
    seven_day_opus: { utilization: 7, resets_at: null },
    seven_day_sonnet: { utilization: 12.5, resets_at: '2026-12-28T00:00:00.000Z' },
    extra_usage: { is_enabled: true, used_credits: 250, monthly_limit: 1000, utilization: 25, currency: 'USD' },
  },
  '/codex': {
    plan_type: 'plus',
    rate_limit: {
      primary_window: { used_percent: 18, limit_window_seconds: 18000, reset_at: '2026-12-22T06:00:00.000Z' },
      secondary_window: { used_percent: 44, limit_window_seconds: 604800, reset_at: '2026-12-28T00:00:00.000Z' },
    },
    credits: { has_credits: true, unlimited: false, balance: 12.5 },
  },
  '/copilot': {
    copilot_plan: 'individual_pro',
    quota_reset_date: future,
    quota_snapshots: {
      premium_interactions: { entitlement: 300, remaining: 120, unlimited: false, overage_count: 0, overage_permitted: false },
      chat: { entitlement: 0, remaining: 0, unlimited: true },
    },
  },
  '/openrouter/api/v1/key': { data: { label: 'test-key', limit: 50, limit_remaining: 35.5, limit_reset: 'monthly', usage: 14.5, usage_daily: 1.2, usage_weekly: 4.5, usage_monthly: 14.5, is_free_tier: false } },
  '/openrouter/api/v1/credits': { data: { total_credits: 100, total_usage: 64.5 } },
  '/deepseek/user/balance': { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.50', granted_balance: '10.00', topped_up_balance: '78.50' }] },
  '/moonshot': { code: 0, status: true, data: { available_balance: 123.45, cash_balance: 100, voucher_balance: 23.45 } },
  '/zai': { code: 200, msg: 'Operation succeeded', success: true, data: { level: 'pro', limits: [
    { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 12, nextResetTime: '2027-01-15T00:00:00.000Z' },
    { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 32, nextResetTime: '2026-12-22T06:00:00.000Z' },
    { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 41, nextResetTime: '2026-12-28T00:00:00.000Z' },
  ] } },
  '/kimi': {
    usage: { limit: 1000, used: 250, remaining: 750, resetTime: '2026-12-28T00:00:00.000Z', limits: [{ window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { usedPercent: 37, resetTime: '2026-12-22T06:00:00.000Z' } }] },
    usages: { limit_5h: { used_ratio: 0.32, reset_time: '2026-12-22T06:00:00.000Z' }, limit_month_total: { used_ratio: 0.55, reset_time: future } },
  },
  '/minimax': { base_resp: { status_code: 0 }, model_remains: [
    { current_interval_remaining_percent: 68, end_time: '2026-12-22T06:00:00.000Z', current_weekly_remaining_percent: 81, weekly_end_time: '2026-12-28T00:00:00.000Z' },
    { current_interval_remaining_percent: 75, end_time: '2026-12-22T06:00:00.000Z', current_weekly_remaining_percent: 90, weekly_end_time: '2026-12-28T00:00:00.000Z' },
  ] },
  '/xiaomi': { object: 'token_plan', plan_code: 'pro', period: { end_at: future }, quota: { total_credits: 1000, used_credits: 275 } },
  '/commandcode/alpha/billing/credits': { data: { credits: { monthlyCredits: 18.5, purchasedCredits: 4, freeCredits: 1, planId: 'individual-pro' }, windowLimits: {
    limited: false, exceeded: false,
    fiveHour: { used: 6, cap: 30, resetAt: '2026-12-22T06:00:00.000Z' },
    weekly: { used: 25, cap: 150, resetAt: '2026-12-28T00:00:00.000Z' },
  } } },
  '/commandcode/alpha/billing/subscriptions': { data: { planId: 'individual-goat', status: 'active', currentPeriodEnd: future } },
  '/commandcode-monthly/credits': {
    data: {
      credits: { monthlyCredits: 39.0771940076, purchasedCredits: 0, freeCredits: 0 },
      windowLimits: {
        limited: true, exceeded: false,
        fiveHour: { used: 0.0438209226, cap: 14, resetAt: future },
        weekly: { used: 14.065106615, cap: 35, resetAt: future },
      },
    },
  },
  '/commandcode-monthly/subscriptions': { data: { planId: 'individual-goat', status: 'active', currentPeriodEnd: future } },
  '/generic': { plan: { name: 'Team Pro' }, data: { balance: 88.5, cash: 60, bonus: 28.5 }, limits: {
    five_hour: { used: 12, limit: 100, resets_at: '2026-12-22T06:00:00.000Z' },
    weekly: { used: 250, limit: 500, resets_at: '2026-12-28T00:00:00.000Z' },
  } },
  '/stepfun': { object: 'account', balance: 88.8, total_cash_balance: 70, total_voucher_balance: 18.8 },
  '/stepfun-ai': { object: 'account', balance: 45.25, total_cash_balance: 40, total_voucher_balance: 5.25 },
  '/novita': { availableBalance: 123450, cashBalance: 100000, creditLimit: 50000, pendingCharges: 0, outstandingInvoices: 0 },
  '/ppio': { availableBalance: '880000', cashBalance: '900000', creditLimit: '100000' },
  '/xiaomi-mimo': { object: 'balance', is_available: true, balance_infos: [{ currency: 'CNY', cash_balance: '10.00', gift_balance: '20.00', frozen_balance: '2.50', credit_limit: '0.00', total_available: '32.50' }] },
  '/deepinfra': { checklist: { stripe_balance: -42.5, overdue_invoices: 0, recent: 3.2 } },
  '/modelscope': { success: true, data: { total_balance: 1500, available_balance: 1300, frozen_amount: 200 } },
  '/vercel': { balance: 25.5 },
  '/aihubmix': { object: 'list', total_usage: 12.5 },
  '/generic-post': { meta: { currency: 'JPY' }, result: { remaining: '1234' } },
  '/generic-query': { data: { balance: 66 } },
};

function customProvider(id: string, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id, custom: true, base_url: 'http://127.0.0.1:9/v1', protocol: 'openai', models: ['quota-probe'], ...extra,
  };
}

beforeAll(async () => {
  quotaServer = http.createServer(async (req, res) => {
    let requestBody = '';
    for await (const chunk of req) requestBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const pathOnly = (req.url ?? '/').split('?')[0] ?? '/';
    quotaRequests.push({ path: pathOnly, url: req.url ?? '', method: req.method ?? 'GET', headers: req.headers, body: requestBody });
    if (failPaths.has(pathOnly)) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Simulated quota endpoint failure' } }));
      return;
    }
    if (pathOnly in fixtures) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(fixtures[pathOnly]));
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `No quota fixture for ${pathOnly}` } }));
    }
  });
  await new Promise<void>((resolve) => quotaServer.listen(0, '127.0.0.1', resolve));
  quotaBase = `http://127.0.0.1:${(quotaServer.address() as AddressInfo).port}`;
  const providers = [
    customProvider('opencode-go', { api_key: 'oc-token', quota: { endpoint: `${quotaBase}/opencode` } }),
    customProvider('anthropic', { credentials: { access_token: 'oat-token' }, quota: { endpoint: `${quotaBase}/anthropic` } }),
    customProvider('openai-codex', { credentials: { access_token: 'codex-token', account_id: 'acct-9' }, quota: { endpoint: `${quotaBase}/codex` } }),
    customProvider('openai-chatgpt', {}),
    customProvider('github-copilot', { api_key: 'gh-token', quota: { endpoint: `${quotaBase}/copilot` } }),
    customProvider('openrouter', { api_key: 'or-key', quota: { endpoint: `${quotaBase}/openrouter/api/v1/key` } }),
    customProvider('deepseek', { api_key: 'ds-key', quota: { endpoint: `${quotaBase}/deepseek/user/balance` } }),
    customProvider('moonshotai-cn', { api_key: 'ms-key', quota: { endpoint: `${quotaBase}/moonshot` } }),
    customProvider('zai-coding-plan', { api_key: 'zai-key', quota: { endpoint: `${quotaBase}/zai` } }),
    customProvider('kimi-code-plan-global', { api_key: 'kimi-key', quota: { endpoint: `${quotaBase}/kimi` } }),
    customProvider('minimax-coding-plan', { api_key: 'mm-key', quota: { endpoint: `${quotaBase}/minimax` } }),
    customProvider('xiaomi-token-plan-cn', { api_key: 'xm-key', quota: { endpoint: `${quotaBase}/xiaomi` } }),
    customProvider('commandcode', { api_key: 'cmd-key', quota: { endpoint: `${quotaBase}/commandcode/alpha/billing/credits` } }),
    customProvider('commandcode-monthly', { api_key: 'cmd-month-key', quota: { adapter: 'commandcode', endpoint: `${quotaBase}/commandcode-monthly/credits` } }),
    customProvider('my-generic', { api_key: 'gen-key', quota: {
      adapter: 'generic', endpoint: `${quotaBase}/generic`, auth: 'bearer', currency: 'CNY',
      plan_path: 'plan.name',
      balance: { path: 'data.balance', label: '账户余额', currency: 'CNY', breakdown: { '现金余额': 'data.cash', '赠金余额': 'data.bonus' } },
      windows: [
        { id: 'five_hour', label: '5 小时窗口', path: 'limits.five_hour.used', limit_path: 'limits.five_hour.limit', unit: 'credits', reset_path: 'limits.five_hour.resets_at', duration_seconds: 18000 },
        { id: 'weekly', label: '每周窗口', path: 'limits.weekly.used', limit_path: 'limits.weekly.limit', unit: 'credits', reset_path: 'limits.weekly.resets_at', duration_seconds: 604800 },
      ],
    } }),
    customProvider('mystery', { api_key: 'mystery-key' }),
    customProvider('none-quota', { api_key: 'none-key', quota: { adapter: 'none' } }),
    customProvider('stepfun', { api_key: 'sf-key', quota: { endpoint: `${quotaBase}/stepfun` } }),
    customProvider('stepfun-ai', { api_key: 'sf-ai-key', quota: { endpoint: `${quotaBase}/stepfun-ai` } }),
    customProvider('novita-ai', { api_key: 'nv-key', quota: { endpoint: `${quotaBase}/novita` } }),
    customProvider('ppio', { api_key: 'ppio-key', quota: { endpoint: `${quotaBase}/ppio` } }),
    customProvider('xiaomi', { api_key: 'mimo-key', quota: { endpoint: `${quotaBase}/xiaomi-mimo` } }),
    customProvider('deepinfra', { api_key: 'di-key', quota: { endpoint: `${quotaBase}/deepinfra` } }),
    customProvider('modelscope', { api_key: 'ms-token', quota: { endpoint: `${quotaBase}/modelscope` } }),
    customProvider('vercel', { api_key: 'vc-key', quota: { endpoint: `${quotaBase}/vercel` } }),
    customProvider('aihubmix', { api_key: 'ahm-key', quota: { endpoint: `${quotaBase}/aihubmix` } }),
    customProvider('my-generic-post', { api_key: 'inference-key', quota: {
      adapter: 'generic', endpoint: `${quotaBase}/generic-post`, method: 'POST', body: { probe: true },
      auth: 'header', auth_header: 'X-Custom-Key', auth_prefix: 'Token', api_key: 'separate-quota-key',
      scale: 0.01, currency: 'JPY', balance: { path: 'result.remaining', label: '剩余额度', currency_path: 'meta.currency' },
    } }),
    customProvider('my-generic-query', { api_key: 'inference-key-2', quota: {
      adapter: 'generic', endpoint: `${quotaBase}/generic-query`, auth: 'query', auth_query: 'api_key', api_key: 'query-secret',
      balance: { path: 'data.balance', label: '余额', currency: 'USD' },
    } }),
  ];
  const text = YAML.stringify({
    gateway: { client_keys: ['gw'], data_dir: '/tmp/quota-test' },
    providers,
  });
  config = parseConfigText(text, { sourcePath: '/tmp/quota-test/config.yaml', env: {} });
  const emptyCatalog: CatalogSnapshot = { source: 'empty', endpoint: '', fetchedAt: 0, providers: {}, includeProviders: [], stale: true, lastError: null };
  const router = buildRouter(config, emptyCatalog);
  db = new GatewayDatabase(':memory:');
  service = new QuotaService(() => router, db, 120_000);
  cards = (await service.getCards()).cards;
});

afterAll(async () => {
  db?.close();
  await new Promise<void>((resolve) => quotaServer?.close(() => resolve()));
});

function card(id: string): QuotaCard {
  const found = cards.find((c) => c.providerId === id);
  if (!found) throw new Error(`Missing quota card ${id}`);
  return found;
}
function win(c: QuotaCard, id: string): QuotaWindow {
  const found = c.data?.windows.find((w) => w.id === id);
  if (!found) throw new Error(`Missing window ${id} on ${c.providerId}: ${JSON.stringify(c.data?.windows)}`);
  return found;
}

describe('provider quota adapters normalized into different card types', () => {
  it('returns one card per configured provider, including explicit unsupported/unconfigured states', () => {
    expect(cards).toHaveLength(28);
    expect(card('mystery').status).toBe('unsupported');
    expect(card('mystery').error).toContain('暂无内置额度适配器');
    expect(card('none-quota').status).toBe('unsupported');
    expect(card('none-quota').adapter).toBeNull();
    expect(card('openai-chatgpt').status).toBe('unconfigured');
    expect(card('openai-chatgpt').error).toContain('凭据');
    for (const c of cards) {
      expect(c.local).toMatchObject({ window: '24h', requests: 0, tokens: 0, costUsd: 0 });
    }
  });

  it('normalizes OpenCode rolling 5-hour, weekly and monthly percent windows', () => {
    const c = card('opencode-go');
    expect(c.status).toBe('ok');
    expect(c.adapter).toBe('opencode');
    expect(c.data?.windows.map((w) => w.id)).toEqual(['5h', '7d', '30d']);
    expect(win(c, '5h')).toMatchObject({ label: '5 小时滚动', kind: 'rolling', percent: 30, used: 30, limit: 100, remaining: 70, unit: 'percent', durationSeconds: 18000, status: 'ok' });
    expect(win(c, '5h').resetsAt).toBe('2026-12-22T06:00:00.000Z');
    expect(win(c, '7d')).toMatchObject({ label: '每周', kind: 'weekly', percent: 100, remaining: 0, status: 'rate-limited', durationSeconds: 604800 });
    expect(win(c, '30d')).toMatchObject({ label: '每月', kind: 'monthly', percent: 50, durationSeconds: 2592000 });
    expect(quotaRequests.find((r) => r.path === '/opencode')?.headers.authorization).toBe('Bearer oc-token');
  });

  it('normalizes Anthropic OAuth subscription usage and extra-usage credits', () => {
    const c = card('anthropic');
    expect(c.status).toBe('ok');
    expect(c.data?.windows.map((w) => w.id)).toEqual(['5h', '7d', '7d-opus', '7d-sonnet']);
    expect(win(c, '5h')).toMatchObject({ percent: 22.5, remaining: 77.5, kind: 'rolling' });
    expect(win(c, '7d')).toMatchObject({ percent: 51, kind: 'weekly' });
    expect(win(c, '7d-opus')).toMatchObject({ percent: 7, label: '每周 · Opus', resetsAt: null });
    expect(win(c, '7d-sonnet')).toMatchObject({ percent: 12.5, label: '每周 · Sonnet', kind: 'weekly' });
    expect(c.data?.extras?.[0]).toMatchObject({ label: '按量超额用量', used: 250, limit: 1000, percent: 25, unit: 'USD' });
    const request = quotaRequests.find((r) => r.path === '/anthropic')!;
    expect(request.headers.authorization).toBe('Bearer oat-token');
    expect(request.headers['anthropic-beta']).toBe('oauth-2025-04-20');
  });

  it('normalizes Codex ChatGPT subscription windows, credits balance and account header', () => {
    const c = card('openai-codex');
    expect(c.status).toBe('ok');
    expect(c.data?.plan?.name).toBe('plus');
    expect(c.data?.windows.map((w) => w.id)).toEqual(['5h', '7d']);
    expect(win(c, '5h')).toMatchObject({ label: '5 小时', percent: 18, kind: 'rolling' });
    expect(win(c, '7d')).toMatchObject({ label: '每周', percent: 44, durationSeconds: 604800 });
    expect(c.data?.balance).toMatchObject({ total: 12.5, currency: 'USD' });
    const request = quotaRequests.find((r) => r.path === '/codex')!;
    expect(request.headers.authorization).toBe('Bearer codex-token');
    expect(request.headers['chatgpt-account-id']).toBe('acct-9');
  });

  it('normalizes GitHub Copilot request entitlements and unlimited buckets', () => {
    const c = card('github-copilot');
    expect(c.status).toBe('ok');
    expect(c.experimental).toBe(true);
    expect(c.data?.plan?.name).toBe('individual_pro');
    const premium = win(c, 'premium_interactions');
    expect(premium).toMatchObject({ label: 'Premium requests', kind: 'monthly', used: 180, limit: 300, remaining: 120, percent: 60, unit: 'requests', resetsAt: future });
    expect(win(c, 'chat')).toMatchObject({ unlimited: true, unit: 'requests' });
    const request = quotaRequests.find((r) => r.path === '/copilot')!;
    expect(request.headers.authorization).toBe('Bearer gh-token');
    expect(request.headers['copilot-integration-id']).toBe('vscode-chat');
  });

  it('merges OpenRouter key limit, daily/weekly/monthly spend and account credits', () => {
    const c = card('openrouter');
    expect(c.status).toBe('ok');
    expect(c.data?.balance).toMatchObject({ total: 35.5, currency: 'USD' });
    const limit = win(c, 'key_limit');
    expect(limit).toMatchObject({ label: 'Key 额度 · monthly', used: 14.5, limit: 50, remaining: 35.5, percent: 29, unit: 'usd', kind: 'monthly' });
    expect(win(c, 'daily')).toMatchObject({ label: '今日花费', used: 1.2, unit: 'usd', percent: null });
    expect(win(c, 'weekly')).toMatchObject({ label: '每周花费', used: 4.5 });
    expect(win(c, 'monthly')).toMatchObject({ label: '每月花费', used: 14.5 });
    expect(c.data?.extras).toEqual(expect.arrayContaining([expect.objectContaining({ label: '账户 Credits 已用 / 总额', used: 64.5, limit: 100, unit: 'USD' })]));
    expect(quotaRequests.filter((r) => r.path.startsWith('/openrouter/')).length).toBeGreaterThanOrEqual(2);
  });

  it('normalizes prepaid wallet balances for DeepSeek and Moonshot', () => {
    const deepseek = card('deepseek');
    expect(deepseek.status).toBe('ok');
    expect(deepseek.data?.balance).toMatchObject({ total: 88.5, currency: 'CNY', label: '账户余额' });
    expect(deepseek.data?.windows).toEqual([]);
    expect(deepseek.data?.extras).toEqual(expect.arrayContaining([expect.objectContaining({ label: '赠金余额', value: 10, unit: 'CNY' }), expect.objectContaining({ label: '充值余额', value: 78.5, unit: 'CNY' })]));
    const moonshot = card('moonshotai-cn');
    expect(moonshot.status).toBe('ok');
    expect(moonshot.data?.balance).toMatchObject({ total: 123.45, currency: 'CNY' });
    expect(moonshot.data?.extras).toEqual(expect.arrayContaining([expect.objectContaining({ label: '现金余额', value: 100 }), expect.objectContaining({ label: '代金券余额', value: 23.45 })]));
    expect(quotaRequests.find((r) => r.path === '/moonshot')?.headers.authorization).toBe('Bearer ms-key');
  });

  it('normalizes GLM Coding Plan token and MCP monthly windows with raw key auth', () => {
    const c = card('zai-coding-plan');
    expect(c.status).toBe('ok');
    expect(c.data?.plan?.name).toBe('GLM Coding Pro');
    expect(c.data?.windows.map((w) => [w.id, w.label, w.percent])).toEqual([['5h', '5 小时', 32], ['7d', '每周', 41], ['mcp', 'MCP 工具 · 每月', 12]]);
    expect(win(c, '7d').durationSeconds).toBe(604800);
    expect(win(c, '7d').resetsAt).toBe('2026-12-28T00:00:00.000Z');
    expect(quotaRequests.find((r) => r.path === '/zai')?.headers.authorization).toBe('zai-key');
  });

  it('normalizes Kimi Coding 5-hour, weekly and monthly ratio pools, choosing the higher used percentage', () => {
    const c = card('kimi-code-plan-global');
    expect(c.status).toBe('ok');
    expect(c.data?.windows.map((w) => w.id)).toEqual(['5h', '7d', '30d']);
    expect(win(c, '5h').percent).toBeCloseTo(37, 6);
    expect(win(c, '7d').percent).toBeCloseTo(25, 6);
    expect(win(c, '30d').percent).toBeCloseTo(55, 6);
    expect(win(c, '30d')).toMatchObject({ label: '每月', kind: 'monthly' });
  });

  it('normalizes MiniMax interval and weekly remaining percentages from the most constrained bucket', () => {
    const c = card('minimax-coding-plan');
    expect(c.status).toBe('ok');
    expect(c.data?.windows.map((w) => w.id)).toEqual(['cycle', '7d']);
    expect(win(c, 'cycle')).toMatchObject({ label: '当前计费周期', kind: 'cycle', percent: 32 });
    expect(win(c, '7d')).toMatchObject({ label: '每周', kind: 'weekly', percent: 19 });
  });

  it('normalizes Xiaomi token-plan credits into a billing-cycle window', () => {
    const c = card('xiaomi-token-plan-cn');
    expect(c.status).toBe('ok');
    expect(c.data?.plan?.name).toBe('pro');
    expect(c.data?.windows[0]).toMatchObject({ id: 'cycle', label: '当前计费周期', used: 275, limit: 1000, remaining: 725, percent: 27.5, unit: 'credits', resetsAt: future });
    expect(quotaRequests.find((r) => r.path === '/xiaomi')?.headers.authorization).toBe('Bearer xm-key');
  });

  it('normalizes Command Code non-public alpha credits, rolling windows and plan subscription', () => {
    const c = card('commandcode');
    expect(c.status).toBe('ok');
    expect(c.experimental).toBe(true);
    expect(c.source).toContain('非公开');
    expect(c.data?.plan).toMatchObject({ name: 'Goat', status: 'active', renewsAt: future });
    expect(c.data?.balance).toMatchObject({ total: 23.5, currency: 'USD', label: '剩余 Credits', resetsAt: future });
    expect(c.data?.windows.map((w) => w.id)).toEqual(['5h', '7d']);
    expect(win(c, '5h')).toMatchObject({ label: '5 小时', kind: 'rolling', used: 6, limit: 30, remaining: 24, percent: 20, unit: 'credits' });
    expect(win(c, '7d')).toMatchObject({ label: '每周', kind: 'weekly', used: 25, limit: 150, percent: expect.closeTo(16.6667, 3), unit: 'credits', remaining: 125 });
    expect(c.data?.extras).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '套餐剩余 Credits', value: 18.5 }),
      expect.objectContaining({ label: '充值剩余 Credits', value: 4 }),
      expect.objectContaining({ label: '赠送剩余 Credits', value: 1 }),
    ]));
    const creditsRequest = quotaRequests.find((r) => r.path === '/commandcode/alpha/billing/credits')!;
    expect(creditsRequest.headers.authorization).toBe('Bearer cmd-key');
    expect(creditsRequest.headers['x-command-code-version']).toBeTruthy();
    expect(quotaRequests.some((r) => r.path === '/commandcode/alpha/billing/subscriptions')).toBe(true);
  });

  it('adds the Command Code monthly window by combining the plan allowance with monthlyCredits and validating live window caps', () => {
    const c = card('commandcode-monthly');
    expect(c).toMatchObject({ status: 'ok', adapter: 'commandcode', experimental: true });
    expect(c.data?.windows.map((w) => w.id)).toEqual(['5h', '7d', '30d']);
    const monthly = win(c, '30d');
    const expectedUsed = 70 - 39.0771940076;
    expect(monthly).toMatchObject({ label: '每月', kind: 'monthly', limit: 70, unit: 'credits', resetsAt: future, durationSeconds: 2_592_000 });
    expect(monthly.used).toBeCloseTo(expectedUsed, 5);
    expect(monthly.remaining).toBeCloseTo(39.0771940076, 6);
    expect(monthly.percent).toBeCloseTo((expectedUsed / 70) * 100, 3);
    expect(c.data?.balance).toMatchObject({ total: 39.077194, currency: 'USD', label: '剩余 Credits' });
    expect(c.data?.plan).toMatchObject({ name: 'Goat', status: 'active', renewsAt: future });
    // The older Command Code fixture has caps 30/150, which match no known plan:
    // its two API windows remain visible, but no monthly denominator is invented.
    expect(card('commandcode').data?.windows.map((w) => w.id)).toEqual(['5h', '7d']);
  });

  it('supports configurable generic JSON quota mappings for arbitrary private providers', () => {
    const c = card('my-generic');
    expect(c.status).toBe('ok');
    expect(c.data?.plan?.name).toBe('Team Pro');
    expect(c.data?.balance).toMatchObject({ total: 88.5, currency: 'CNY', label: '账户余额' });
    expect(c.data?.extras).toEqual(expect.arrayContaining([expect.objectContaining({ label: '现金余额', value: 60 }), expect.objectContaining({ label: '赠金余额', value: 28.5 })]));
    expect(win(c, 'five_hour')).toMatchObject({ label: '5 小时窗口', kind: 'rolling', used: 12, limit: 100, remaining: 88, percent: 12, unit: 'credits', resetsAt: '2026-12-22T06:00:00.000Z', durationSeconds: 18000 });
    expect(win(c, 'weekly')).toMatchObject({ label: '每周窗口', kind: 'weekly', used: 250, limit: 500, remaining: 250, percent: 50, durationSeconds: 604800 });
    expect(quotaRequests.find((r) => r.path === '/generic')?.headers.authorization).toBe('Bearer gen-key');
  });

  it('normalizes StepFun, Novita, PPIO, Xiaomi MiMo, DeepInfra, ModelScope, Vercel and AIHubMix balance presets', () => {
    const stepfun = card('stepfun');
    expect(stepfun).toMatchObject({ status: 'ok', adapter: 'stepfun' });
    expect(stepfun.data?.balance).toMatchObject({ total: 88.8, currency: 'CNY', label: '账户余额' });
    expect(stepfun.data?.extras).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '现金余额', value: 70 }),
      expect.objectContaining({ label: '代金券余额', value: 18.8 }),
    ]));
    expect(quotaRequests.find((r) => r.path === '/stepfun')?.headers.authorization).toBe('Bearer sf-key');
    expect(card('stepfun-ai').data?.balance).toMatchObject({ total: 45.25, currency: 'USD' });

    const novita = card('novita-ai');
    expect(novita).toMatchObject({ status: 'ok', adapter: 'novita' });
    expect(novita.data?.balance?.total).toBeCloseTo(12.345, 6);
    expect(novita.data?.balance?.currency).toBe('USD');
    expect(novita.data?.extras).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '现金余额', value: 10 }),
      expect.objectContaining({ label: '信用额度', value: 5 }),
    ]));

    const ppio = card('ppio');
    expect(ppio).toMatchObject({ status: 'ok', adapter: 'ppio' });
    expect(ppio.data?.balance).toMatchObject({ total: 88, currency: 'CNY' });
    expect(ppio.data?.extras).toEqual(expect.arrayContaining([expect.objectContaining({ label: '现金余额', value: 90 })]));

    const mimo = card('xiaomi');
    expect(mimo).toMatchObject({ status: 'ok', adapter: 'xiaomi-mimo' });
    expect(mimo.data?.balance).toMatchObject({ total: 30, currency: 'CNY', label: '可用余额' });
    expect(mimo.data?.extras).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '现金余额', value: 10 }),
      expect.objectContaining({ label: '赠送余额', value: 20 }),
      expect.objectContaining({ label: '冻结金额', value: 2.5 }),
    ]));

    const deepinfra = card('deepinfra');
    expect(deepinfra).toMatchObject({ status: 'ok', adapter: 'deepinfra' });
    // DeepInfra reports funds as a negative stripe_balance.
    expect(deepinfra.data?.balance).toMatchObject({ total: 42.5, currency: 'USD', label: '可用余额' });
    expect(deepinfra.data?.extras).toEqual(expect.arrayContaining([expect.objectContaining({ label: '逾期账单', value: 0 })]));

    const modelscope = card('modelscope');
    expect(modelscope).toMatchObject({ status: 'ok', adapter: 'modelscope' });
    expect(modelscope.data?.balance).toMatchObject({ total: 1300, currency: '魔粒', label: '可用魔粒' });
    expect(modelscope.data?.extras).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '总余额（含冻结）', value: 1500 }),
      expect.objectContaining({ label: '冻结金额', value: 200 }),
    ]));

    const vercel = card('vercel');
    expect(vercel).toMatchObject({ status: 'ok', adapter: 'vercel-ai-gateway' });
    expect(vercel.data?.balance).toMatchObject({ total: 25.5, currency: 'USD', label: '剩余 Credits' });

    const aihubmix = card('aihubmix');
    expect(aihubmix).toMatchObject({ status: 'ok', adapter: 'aihubmix', experimental: true });
    expect(aihubmix.data?.balance).toMatchObject({ total: 12.5, currency: 'USD', label: 'Key 剩余额度' });
  });

  it('supports custom methods, request bodies, custom auth headers, query credentials, standalone keys and numeric scaling', () => {
    const post = card('my-generic-post');
    expect(post).toMatchObject({ status: 'ok', adapter: 'generic' });
    expect(post.data?.balance).toMatchObject({ total: 12.34, currency: 'JPY', label: '剩余额度' });
    const postRequest = quotaRequests.filter((r) => r.path === '/generic-post').at(-1)!;
    expect(postRequest.method).toBe('POST');
    expect(JSON.parse(postRequest.body)).toEqual({ probe: true });
    expect(postRequest.headers['x-custom-key']).toBe('Token separate-quota-key');
    expect(postRequest.headers.authorization).toBeUndefined();
    expect(String(postRequest.headers['content-type'])).toContain('application/json');

    const query = card('my-generic-query');
    expect(query).toMatchObject({ status: 'ok', adapter: 'generic' });
    expect(query.data?.balance).toMatchObject({ total: 66, currency: 'USD', label: '余额' });
    const queryRequest = quotaRequests.filter((r) => r.path === '/generic-query').at(-1)!;
    expect(queryRequest.method).toBe('GET');
    expect(queryRequest.url).toContain('api_key=query-secret');
    expect(queryRequest.headers.authorization).toBeUndefined();
  });

  it('previews unsaved quota mappings with live credentials, restores redacted secrets and returns raw JSON for path discovery', async () => {
    const preview = await service.preview('my-generic', {
      adapter: 'generic', endpoint: `${quotaBase}/generic`, auth: 'bearer',
      balance: { path: 'data.balance', currency: 'USD', label: '预演余额' },
    });
    expect(preview).toMatchObject({ ok: true, status: 'ok', adapter: 'generic' });
    expect(preview.data?.balance).toMatchObject({ total: 88.5, currency: 'USD', label: '预演余额' });
    expect(preview.raw).toMatchObject({ data: { balance: 88.5 } });
    expect(preview.error).toBeUndefined();

    const restored = await service.preview('my-generic-post', {
      adapter: 'generic', endpoint: `${quotaBase}/generic-post`, method: 'POST', body: { probe: true },
      auth: 'header', auth_header: 'X-Custom-Key', api_key: SECRET_SENTINEL,
      balance: { path: 'result.remaining' },
    });
    expect(restored.ok).toBe(true);
    const restoredRequest = quotaRequests.filter((r) => r.path === '/generic-post').at(-1)!;
    expect(restoredRequest.headers['x-custom-key']).toBe('Token separate-quota-key');

    const unsupported = await service.preview('mystery', { adapter: 'auto' });
    expect(unsupported).toMatchObject({ ok: false, status: 'unsupported' });
    expect(unsupported.error).toContain('没有可用的自动额度适配器');
  });

  it('serves cached values within TTL, refreshes on force, and keeps the last good snapshot marked stale on failure', async () => {
    const before = quotaRequests.filter((r) => r.path === '/opencode').length;
    const cached = await service.getCards();
    expect(cached.cards.find((c) => c.providerId === 'opencode-go')?.status).toBe('ok');
    expect(quotaRequests.filter((r) => r.path === '/opencode').length).toBe(before);
    failPaths.add('/opencode');
    try {
      const failedRefresh = await service.getCards({ refresh: true });
      const cardAfter = failedRefresh.cards.find((c) => c.providerId === 'opencode-go')!;
      expect(cardAfter.status).toBe('error');
      expect(cardAfter.stale).toBe(true);
      expect(cardAfter.error).toContain('Simulated quota endpoint failure');
      expect(cardAfter.data?.windows.map((w) => w.id)).toEqual(['5h', '7d', '30d']);
      expect(win(cardAfter, '5h').percent).toBe(30);
      expect(quotaRequests.filter((r) => r.path === '/opencode').length).toBeGreaterThan(before);
      // A persisted successful snapshot survives a new service instance (e.g. restart).
      const second = new QuotaService(() => buildRouter(config, { source: 'empty', endpoint: '', fetchedAt: 0, providers: {}, includeProviders: [], stale: true, lastError: null }), db, 120_000);
      const recovered = (await second.getCards()).cards.find((c) => c.providerId === 'deepseek')!;
      expect(recovered.status).toBe('ok');
      expect(recovered.data?.balance?.total).toBe(88.5);
    } finally {
      failPaths.delete('/opencode');
    }
  });
});
