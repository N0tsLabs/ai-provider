import fs from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntime, type GatewayRuntime } from '../src/app.js';
import { makeTempDir, makeTestConfig, startMockWorld, type MockWorld } from './helpers.js';

let world: MockWorld;
let runtime: GatewayRuntime;
let tmp: string;
let base: string;
let originalModelsUrl: string | undefined;
const ADMIN = { 'x-admin-key': 'admin-test-key' };
const CLIENT = { Authorization: 'Bearer gw-test-key' };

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

beforeAll(async () => {
  originalModelsUrl = process.env.MODELS_DEV_URL;
  world = await startMockWorld();
  tmp = await makeTempDir('gateway-provider-disable-');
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
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  if (originalModelsUrl === undefined) delete process.env.MODELS_DEV_URL; else process.env.MODELS_DEV_URL = originalModelsUrl;
});

describe('manually disabling a provider', () => {
  it('removes it immediately from routing, models and dedicated APIs without deleting config or balance data, and re-enables live', async () => {
    const before = await call('/admin/api/config-document', { headers: ADMIN });
    const target = structuredClone(before.body.document);
    const flaky = target.providers.find((p: any) => p.id === 'primary-flaky');
    flaky.disabled = true;
    const disabled = await call('/admin/api/config-document', { method: 'PUT', headers: ADMIN, body: { document: target, expectedVersion: before.body.version } });
    expect(disabled.status).toBe(200);
    expect(runtime.configManager.getConfig().providers.find((p) => p.id === 'primary-flaky')?.disabled).toBe(true);
    expect(runtime.getRouter().providers.get('primary-flaky')).toMatchObject({ disabled: true, ready: false });
    expect(runtime.getRouter().providers.get('backup-solid')).toMatchObject({ disabled: false, ready: true });

    const listed = await call('/admin/api/providers', { headers: ADMIN });
    expect(listed.body.providers.find((p: any) => p.id === 'primary-flaky')).toMatchObject({ disabled: true, ready: false, modelsEnabled: 1 });
    const models = await call('/v1/models', { headers: CLIENT });
    const ids = models.body.data.map((m: any) => m.id);
    expect(ids).not.toContain('primary-flaky/resilient-model');
    expect(ids).toContain('resilient-model');
    const dedicatedModels = await call('/p/primary-flaky/v1/models', { headers: CLIENT });
    expect(dedicatedModels.status).toBe(200);
    expect(dedicatedModels.body.data).toEqual([]);
    const callsBefore = world.calls.length;
    const dedicatedInference = await call('/p/primary-flaky/v1/chat/completions', { headers: CLIENT, method: 'POST', body: { model: 'resilient-model', messages: [{ role: 'user', content: 'must be blocked' }] } });
    expect(dedicatedInference.status).toBe(404);
    expect(world.calls.length).toBe(callsBefore);

    // Unified routing skips the disabled high-priority provider and succeeds on backup.
    const unified = await call('/v1/chat/completions', { headers: CLIENT, method: 'POST', body: { model: 'resilient-model', messages: [{ role: 'user', content: 'route around disabled provider' }] } });
    expect(unified.status).toBe(200);
    expect(world.calls.at(-1)?.url).toBe('/backup/v1/chat/completions');

    // Disabled providers remain in the quota card list so their balance/plan can still be inspected.
    const quota = await call('/admin/api/quota', { headers: ADMIN });
    expect(quota.status).toBe(200);
    expect(quota.body.cards.find((c: any) => c.providerId === 'primary-flaky')).toBeTruthy();

    // Config is preserved (not deleted); enabling again restores the provider and its dedicated models.
    const current = await call('/admin/api/config-document', { headers: ADMIN });
    const enabled = structuredClone(current.body.document);
    delete enabled.providers.find((p: any) => p.id === 'primary-flaky').disabled;
    const restored = await call('/admin/api/config-document', { method: 'PUT', headers: ADMIN, body: { document: enabled, expectedVersion: current.body.version } });
    expect(restored.status).toBe(200);
    expect(runtime.getRouter().providers.get('primary-flaky')).toMatchObject({ disabled: false, ready: true });
    expect((await call('/p/primary-flaky/v1/models', { headers: CLIENT })).body.data.map((m: any) => m.id)).toContain('resilient-model');
    expect((await call('/v1/models', { headers: CLIENT })).body.data.map((m: any) => m.id)).toContain('primary-flaky/resilient-model');
  });
});
