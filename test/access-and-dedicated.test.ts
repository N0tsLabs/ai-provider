import fs from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntime, type GatewayRuntime } from '../src/app.js';
import { ClientKeyStore } from '../src/admin/clientKeys.js';
import { makeTempDir, startMockWorld, type MockWorld } from './helpers.js';

let world: MockWorld;
let runtime: GatewayRuntime;
let tmp: string;
let base: string;
let originalModelsUrl: string | undefined;
const INITIAL_KEY = 'gw-initial-key-2026';
const CUSTOM_KEY = 'my-gateway-key-2026';
const ADMIN = { 'x-admin-key': 'admin-test-key' };

async function json(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: string | undefined;
  if (options.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(options.body); }
  const response = await fetch(`${base}${pathname}`, { method: options.method ?? (body === undefined ? 'GET' : 'POST'), headers, body });
  const text = await response.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

beforeAll(async () => {
  originalModelsUrl = process.env.MODELS_DEV_URL;
  world = await startMockWorld();
  tmp = await makeTempDir('gateway-access-dedicated-');
  const configPath = path.join(tmp, 'config.yaml');
  await fs.writeFile(configPath, [
    'gateway:',
    '  data_dir: "./data"',
    '  client_keys: ["gw-initial-key-2026"]',
    '  request_timeout_ms: 5000',
    '  stream_idle_timeout_ms: 5000',
    '  catalog:',
    '    ttl_hours: 24',
    'providers:',
    '  - id: openai',
    '    credentials:',
    '      api_key: "up-openai-secret"',
    '    enabled_models:',
    '      - gpt-mock',
    '      - gpt-error-400',
    '    priority: 100',
    '    overrides:',
    '      protocol: openai',
    `      base_url: "${world.baseUrl}/v1"`,
    '  - id: anthropic',
    '    credentials:',
    '      api_key: "up-anthropic-secret"',
    '    enabled_models:',
    '      - claude-mock',
    '    priority: 90',
    '    overrides:',
    `      base_url: "${world.baseUrl}/anthropic/v1"`,
    '',
  ].join('\n'), 'utf8');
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
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  if (originalModelsUrl === undefined) delete process.env.MODELS_DEV_URL; else process.env.MODELS_DEV_URL = originalModelsUrl;
});

describe('editable gateway API key and unrestricted provider-dedicated models', () => {
  it('lets the admin set a memorable gateway API key; new key works immediately and the old key is rejected and replaced on disk', async () => {
    const oldAuth = { Authorization: `Bearer ${INITIAL_KEY}` };
    expect((await json('/v1/models', { headers: oldAuth })).status).toBe(200);
    const short = await json('/admin/api/client-key', { headers: ADMIN, method: 'PUT', body: { key: 'short' } });
    expect(short.status).toBe(400);
    expect(short.body.error.code).toBe('client_key_too_short');
    const spaces = await json('/admin/api/client-key', { headers: ADMIN, method: 'PUT', body: { key: 'not allowed with spaces' } });
    expect(spaces.status).toBe(400);
    expect(spaces.body.error.code).toBe('invalid_client_key');
    const update = await json('/admin/api/client-key', { headers: ADMIN, method: 'PUT', body: { key: CUSTOM_KEY } });
    expect(update.status).toBe(200);
    expect(update.body).toMatchObject({ ok: true, clientKeys: [CUSTOM_KEY] });
    const info = await json('/admin/api/access-info', { headers: ADMIN });
    expect(info.body.clientKeys).toEqual([CUSTOM_KEY]);
    expect((await json('/v1/models', { headers: oldAuth })).status).toBe(401);
    const newAuth = { Authorization: `Bearer ${CUSTOM_KEY}` };
    expect((await json('/v1/models', { headers: newAuth })).status).toBe(200);
    expect((await json('/p/openai/v1/chat/completions', { headers: { 'x-api-key': CUSTOM_KEY }, body: { model: 'gpt-alt', messages: [{ role: 'user', content: 'custom key works' }] } })).status).toBe(200);
    const file = path.join(tmp, 'data', 'client-keys.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(saved.keys).toEqual([CUSTOM_KEY]);
    const reopened = new ClientKeyStore(path.join(tmp, 'data'));
    await reopened.init();
    expect(reopened.effectiveKeys(['env-fallback-key'])).toEqual([CUSTOM_KEY]);
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('keeps unified model list filtered by selected models while provider-dedicated endpoints expose and call all provider models', async () => {
    const auth = { Authorization: `Bearer ${CUSTOM_KEY}` };
    const unified = await json('/v1/models', { headers: auth });
    const ids = unified.body.data.map((m: any) => m.id);
    expect(ids).toContain('gpt-mock');
    expect(ids).toContain('claude-mock');
    expect(ids).not.toContain('gpt-alt');
    expect(ids).not.toContain('claude-overloaded');

    const openaiAll = await json('/p/openai/v1/models', { headers: auth });
    const openaiIds = openaiAll.body.data.map((m: any) => m.id);
    expect(openaiIds).toEqual(expect.arrayContaining(['gpt-mock', 'gpt-alt', 'gpt-error-400', 'gpt-error-429']));
    expect(openaiIds).not.toContain('embed-mock');
    const anthropicShape = await json('/p/openai/v1/models', { headers: { 'x-api-key': CUSTOM_KEY, 'anthropic-version': '2023-06-01' } });
    expect(anthropicShape.body.data.map((m: any) => m.id)).toContain('gpt-alt');
    const anthropicAll = await json('/p/anthropic/v1/models', { headers: auth });
    expect(anthropicAll.body.data.map((m: any) => m.id)).toEqual(['claude-mock', 'claude-overloaded']);

    const dedicated = await json('/p/openai/v1/chat/completions', { headers: auth, body: { model: 'gpt-alt', messages: [{ role: 'user', content: 'dedicated ignores enabled subset' }] } });
    expect(dedicated.status).toBe(200);
    expect(dedicated.body.model).toBeTruthy();
    // Unified route still respects the user's selected-model filter.
    expect((await json('/v1/chat/completions', { headers: auth, body: { model: 'gpt-alt', messages: [{ role: 'user', content: 'not in unified' }] } })).status).toBe(404);
    const providers = await json('/admin/api/providers', { headers: ADMIN });
    const openai = providers.body.providers.find((p: any) => p.id === 'openai');
    expect(openai.enabledModels).toEqual(['gpt-mock', 'gpt-error-400']);
    expect(openai.modelsAvailable).toBeGreaterThanOrEqual(4);
    expect(openai.availableModels).toEqual(expect.arrayContaining(['gpt-alt', 'gpt-error-429']));
  });

  it('tests one model with a minimal ping request and returns latency or an upstream error instead of full chat content', async () => {
    const ok = await json('/admin/api/models/test', { headers: ADMIN, body: { model: 'gpt-mock' } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, model: 'gpt-mock', providerId: 'openai', providerName: 'OpenAI Mock', statusCode: 200, error: null });
    expect(ok.body.latencyMs).toBeGreaterThanOrEqual(0);
    expect(ok.body).not.toHaveProperty('content');
    const lastCall = world.calls.at(-1)!;
    expect(lastCall.method).toBe('POST');
    expect(lastCall.url).toBe('/v1/chat/completions');
    expect(lastCall.body.max_completion_tokens).toBe(16);
    expect(lastCall.body.stream).toBe(false);
    expect(lastCall.body.messages).toEqual([{ role: 'user', content: 'ping' }]);
    expect(lastCall.body).not.toHaveProperty('tools');
    const failed = await json('/admin/api/models/test', { headers: ADMIN, body: { model: 'gpt-error-400' } });
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ ok: false, providerId: 'openai', statusCode: 400 });
    expect(typeof failed.body.error).toBe('string');
    const missing = await json('/admin/api/models/test', { headers: ADMIN, body: { model: 'not-enabled-or-missing' } });
    expect(missing.status).toBe(404);
    expect((await json('/admin/api/models/test', { body: { model: 'gpt-mock' } })).status).toBe(401);
  });
});
