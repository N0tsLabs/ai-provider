import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntime, type GatewayRuntime } from '../src/app.js';
import { SECRET_SENTINEL } from '../src/config/config.js';
import { makeTempDir, makeTestConfig, startMockWorld, type MockWorld } from './helpers.js';

let world: MockWorld;
let runtime: GatewayRuntime;
let tmp: string;
let base: string;
let quotaServer: http.Server;
let quotaBase = '';
let originalModelsUrl: string | undefined;
const ADMIN = { 'x-admin-key': 'admin-test-key' };
const requests: Array<{ path: string; method: string; headers: http.IncomingHttpHeaders; body: string }> = [];
const resetAt = '2027-01-01T00:00:00.000Z';
const fixtures: Record<string, unknown> = {
  '/balance': {
    data: {
      amount: '321.50', currency: 'CNY', cash: 300, bonus: 21.5,
      usage: { five_hour: { used: 30, limit: 100, resets_at: resetAt } },
    },
  },
  '/balance-post': {
    result: { value: '12345', plan: 'Team', used: 5, cap: 20, resets_at: resetAt },
  },
};

async function call(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const init: RequestInit = { method: options.method ?? 'GET', headers };
  if (options.body !== undefined) { headers['content-type'] = 'application/json'; init.body = JSON.stringify(options.body); }
  const response = await fetch(`${base}${pathname}`, init);
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

async function currentDocument() {
  const response = await call('/admin/api/config-document', { headers: ADMIN });
  expect(response.status).toBe(200);
  return { document: structuredClone(response.body.document), version: response.body.version as number };
}

async function saveDocument(document: any, expectedVersion: number) {
  const response = await call('/admin/api/config-document', { method: 'PUT', headers: ADMIN, body: { document, expectedVersion } });
  expect(response.status).toBe(200);
}

async function quotaCard(id: string, predicate: (card: any) => boolean) {
  let card: any;
  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await call('/admin/api/quota', { headers: ADMIN });
    expect(response.status).toBe(200);
    card = response.body.cards.find((entry: any) => entry.providerId === id);
    if (card && predicate(card)) return card;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return card;
}

const getDraft = () => ({
  adapter: 'generic',
  endpoint: `${quotaBase}/balance`,
  auth: 'bearer',
  balance: {
    path: 'data.amount', label: '账户余额', currency_path: 'data.currency',
    breakdown: { '现金余额': 'data.cash', '赠金余额': 'data.bonus' },
  },
  windows: [{
    id: 'five_hour', label: '5 小时窗口', path: 'data.usage.five_hour.used',
    limit_path: 'data.usage.five_hour.limit', unit: 'percent',
    reset_path: 'data.usage.five_hour.resets_at', duration_seconds: 18000,
  }],
});

const postDraft = () => ({
  adapter: 'generic',
  endpoint: `${quotaBase}/balance-post`,
  method: 'POST',
  body: { probe: 'custom' },
  auth: 'header',
  auth_header: 'X-Balance-Key',
  api_key: 'quota-only-secret',
  scale: 0.1,
  plan_path: 'result.plan',
  balance: { path: 'result.value', label: '专用余额', currency: 'USD' },
  windows: [{
    id: 'weekly', label: '每周', path: 'result.used', limit_path: 'result.cap',
    unit: 'credits', kind: 'weekly', reset_path: 'result.resets_at', duration_seconds: 604800,
  }],
});

beforeAll(async () => {
  originalModelsUrl = process.env.MODELS_DEV_URL;
  quotaServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const pathOnly = (req.url ?? '/').split('?')[0] ?? '/';
    requests.push({ path: pathOnly, method: req.method ?? 'GET', headers: req.headers, body });
    if (pathOnly in fixtures) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(fixtures[pathOnly]));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `No quota fixture for ${pathOnly}` } }));
  });
  await new Promise<void>((resolve) => quotaServer.listen(0, '127.0.0.1', resolve));
  quotaBase = `http://127.0.0.1:${(quotaServer.address() as AddressInfo).port}`;

  world = await startMockWorld();
  tmp = await makeTempDir('gateway-quota-config-');
  const configPath = path.join(tmp, 'config.yaml');
  await fs.writeFile(configPath, makeTestConfig(world.baseUrl), 'utf8');
  process.env.MODELS_DEV_URL = `${world.baseUrl}/api.json`;
  delete process.env.USE_MODELS_DEV_V2;
  runtime = await createRuntime({ configPath, watchConfig: false, logger: false });
  await runtime.adminAuth.setup('admin-test-key');
  await runtime.app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(runtime.app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await runtime?.close();
  await world?.close();
  await new Promise<void>((resolve) => quotaServer?.close(() => resolve()));
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  if (originalModelsUrl === undefined) delete process.env.MODELS_DEV_URL; else process.env.MODELS_DEV_URL = originalModelsUrl;
});

describe('custom quota configuration through the admin API', () => {
  it('previews an unsaved JSON mapping with the provider inference credential without persisting or caching it', async () => {
    const { document, version } = await currentDocument();
    document.providers.push({
      id: 'custom-quota', custom: true, name: 'Custom Quota',
      base_url: `${world.baseUrl}/v1`, protocol: 'openai', api_key: 'inference-only-key',
      models: ['gpt-mock'], priority: 10,
    });
    await saveDocument(document, version);

    const before = await call('/admin/api/quota', { headers: ADMIN });
    expect(before.body.cards.find((card: any) => card.providerId === 'custom-quota')).toMatchObject({ status: 'unsupported', adapter: null });

    const preview = await call('/admin/api/quota/preview', { method: 'POST', headers: ADMIN, body: { providerId: 'custom-quota', quota: getDraft() } });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ ok: true, status: 'ok', adapter: 'generic' });
    expect(preview.body.data.balance).toMatchObject({ total: 321.5, currency: 'CNY', label: '账户余额' });
    expect(preview.body.data.balance).not.toHaveProperty('breakdown');
    expect(preview.body.data.windows[0]).toMatchObject({ id: 'five_hour', label: '5 小时窗口', percent: 30, remaining: 70, limit: 100, unit: 'percent', resetsAt: '2027-01-01T00:00:00.000Z' });
    expect(preview.body.raw).toMatchObject({ data: { amount: '321.50' } });
    const previewRequest = requests.filter((request) => request.path === '/balance').at(-1)!;
    expect(previewRequest.headers.authorization).toBe('Bearer inference-only-key');

    const afterPreview = await currentDocument();
    const provider = afterPreview.document.providers.find((entry: any) => entry.id === 'custom-quota');
    expect(provider.overrides?.quota).toBeUndefined();
    expect(provider.quota).toBeUndefined();
    const card = await call('/admin/api/quota', { headers: ADMIN });
    expect(card.body.cards.find((entry: any) => entry.providerId === 'custom-quota')).toMatchObject({ status: 'unsupported', adapter: null });
  });

  it('saves a generic mapping, hot-reloads it and exposes the extracted balance and package windows', async () => {
    const { document, version } = await currentDocument();
    const provider = document.providers.find((entry: any) => entry.id === 'custom-quota');
    provider.overrides = { ...(provider.overrides ?? {}), quota: getDraft() };
    await saveDocument(document, version);

    const card = await quotaCard('custom-quota', (entry) => entry.status === 'ok');
    expect(card).toMatchObject({ status: 'ok', adapter: 'generic', source: 'Custom JSON quota mapping' });
    expect(card.data.balance).toMatchObject({ total: 321.5, currency: 'CNY', label: '账户余额' });
    expect(card.data.extras).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '现金余额', value: 300, unit: 'CNY' }),
      expect.objectContaining({ label: '赠金余额', value: 21.5, unit: 'CNY' }),
    ]));
    expect(card.data.windows[0]).toMatchObject({ label: '5 小时窗口', used: 30, limit: 100, remaining: 70, percent: 30, unit: 'percent', resetsAt: '2027-01-01T00:00:00.000Z' });
    const saved = await currentDocument();
    expect(saved.document.providers.find((entry: any) => entry.id === 'custom-quota').overrides.quota.adapter).toBe('generic');
  });

  it('uses POST, a custom auth header, a separate redacted credential and scaling, and restores that credential in previews', async () => {
    const { document, version } = await currentDocument();
    const provider = document.providers.find((entry: any) => entry.id === 'custom-quota');
    provider.overrides.quota = postDraft();
    await saveDocument(document, version);

    const card = await quotaCard('custom-quota', (entry) => entry.status === 'ok' && entry.data?.balance?.total === 1234.5);
    expect(card.data.balance).toMatchObject({ total: 1234.5, currency: 'USD', label: '专用余额' });
    expect(card.data.plan).toMatchObject({ name: 'Team' });
    expect(card.data.windows[0]).toMatchObject({ label: '每周', used: 0.5, limit: 2, remaining: 1.5, percent: 25, unit: 'credits', resetsAt: '2027-01-01T00:00:00.000Z' });
    const postRequest = requests.filter((request) => request.path === '/balance-post').at(-1)!;
    expect(postRequest.method).toBe('POST');
    expect(JSON.parse(postRequest.body)).toEqual({ probe: 'custom' });
    expect(postRequest.headers['x-balance-key']).toBe('quota-only-secret');
    expect(postRequest.headers.authorization).toBeUndefined();

    const redacted = await call('/admin/api/config-document', { headers: ADMIN });
    expect(redacted.body.document.providers.find((entry: any) => entry.id === 'custom-quota').overrides.quota.api_key).toBe(SECRET_SENTINEL);
    expect(JSON.stringify(redacted.body)).not.toContain('quota-only-secret');

    const beforePreview = requests.length;
    const preview = await call('/admin/api/quota/preview', {
      method: 'POST', headers: ADMIN,
      body: { providerId: 'custom-quota', quota: { ...postDraft(), api_key: SECRET_SENTINEL } },
    });
    expect(preview.body).toMatchObject({ ok: true, status: 'ok', adapter: 'generic' });
    expect(preview.body.data.balance.total).toBe(1234.5);
    const previewRequests = requests.slice(beforePreview).filter((request) => request.path === '/balance-post');
    expect(previewRequests).toHaveLength(1);
    expect(previewRequests[0]!.headers['x-balance-key']).toBe('quota-only-secret');
  });
});
