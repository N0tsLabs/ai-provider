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
let originalAdminKey: string | undefined;

async function request(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<{ status: number; body: any }> {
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
  originalAdminKey = process.env.GATEWAY_ADMIN_KEY;
  world = await startMockWorld();
  tmp = await makeTempDir('gateway-admin-setup-');
  const configPath = path.join(tmp, 'config.yaml');
  // Old deployments may still have admin_key in YAML or GATEWAY_ADMIN_KEY in
  // .env. They must no longer bypass first-run browser password setup.
  await fs.writeFile(configPath, makeTestConfig(world.baseUrl).replace('gateway:\n', 'gateway:\n  admin_key: "legacy-yaml-admin-key"\n'), 'utf8');
  process.env.MODELS_DEV_URL = `${world.baseUrl}/api.json`;
  process.env.GATEWAY_ADMIN_KEY = 'legacy-env-admin-key';
  runtime = await createRuntime({ configPath, watchConfig: false, logger: false });
  await runtime.app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(runtime.app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await runtime?.close();
  await world?.close();
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  if (originalModelsUrl === undefined) delete process.env.MODELS_DEV_URL; else process.env.MODELS_DEV_URL = originalModelsUrl;
  if (originalAdminKey === undefined) delete process.env.GATEWAY_ADMIN_KEY; else process.env.GATEWAY_ADMIN_KEY = originalAdminKey;
});

describe('browser first-run admin password setup', () => {
  it('blocks admin APIs until initialization, lets the first visitor choose a password, then accepts only that password', async () => {
    const initial = await request('/admin/api/auth/status');
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({ initialized: false, method: null, setupRequired: true, minPasswordLength: 8 });

    const blocked = await request('/admin/api/overview');
    expect(blocked.status).toBe(401);
    expect(blocked.body.error).toMatchObject({ code: 'admin_setup_required', type: 'authentication_error' });
    const candidateBlocked = await request('/admin/api/config', { headers: { 'x-admin-key': 'some-guess' } });
    expect(candidateBlocked.status).toBe(401);
    expect(candidateBlocked.body.error.code).toBe('admin_setup_required');

    const weak = await request('/admin/api/auth/setup', { method: 'POST', body: { password: '1234' } });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('weak_admin_password');
    expect((await request('/admin/api/auth/status')).body.initialized).toBe(false);

    const chosen = 'Pilot-Gateway-2026!';
    const setup = await request('/admin/api/auth/setup', { method: 'POST', body: { password: `  ${chosen}  ` } });
    expect(setup.status).toBe(200);
    expect(setup.body).toMatchObject({ ok: true, initialized: true, method: 'password' });
    const afterSetup = await request('/admin/api/auth/status');
    expect(afterSetup.body).toMatchObject({ initialized: true, method: 'password', setupRequired: false });

    const again = await request('/admin/api/auth/setup', { method: 'POST', body: { password: 'Another-Password-99!' } });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('admin_already_initialized');

    const wrong = await request('/admin/api/overview', { headers: { 'x-admin-key': 'wrong-password' } });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('invalid_admin_key');
    const legacyYamlKey = await request('/admin/api/overview', { headers: { 'x-admin-key': 'legacy-yaml-admin-key' } });
    expect(legacyYamlKey.status).toBe(401);
    const legacyEnvKey = await request('/admin/api/overview', { headers: { 'x-admin-key': 'legacy-env-admin-key' } });
    expect(legacyEnvKey.status).toBe(401);
    const password = await request('/admin/api/overview', { headers: { 'x-admin-key': chosen } });
    expect(password.status).toBe(200);
    expect(password.body.providers.configured).toBeGreaterThan(0);
    const bearer = await request('/admin/api/access-info', { headers: { Authorization: `Bearer ${chosen}` } });
    expect(bearer.status).toBe(200);
    expect(bearer.body.clientKeys).toEqual(['gw-test-key', 'gw-second-key']);
    expect(JSON.stringify(bearer.body)).not.toContain(chosen);

    const file = path.join(tmp, 'data', 'admin-auth.json');
    const persisted = await fs.readFile(file, 'utf8');
    expect(persisted).toContain('"algorithm": "scrypt"');
    expect(persisted).not.toContain(chosen);
  });
});
