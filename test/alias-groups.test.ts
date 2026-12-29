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

beforeAll(async () => {
  originalModelsUrl = process.env.MODELS_DEV_URL;
  world = await startMockWorld();
  tmp = await makeTempDir('gateway-alias-groups-');
  const configPath = path.join(tmp, 'config.yaml');
  const group = [
    'model_aliases:',
    '  DeepSeek:',
    '    - primary-flaky/resilient-model',
    '    - anthropic/claude-mock',
    '    - my-local-vllm/qwen-local',
  ].join('\n');
  await fs.writeFile(configPath, makeTestConfig(world.baseUrl).replace('model_aliases:', group), 'utf8');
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

describe('many-to-one model alias groups', () => {
  it('merges and orders all group targets by service-provider priority, deduplicates candidates, and exposes one alias in models', async () => {
    const route = runtime.getRouter().resolveModel('DeepSeek');
    expect(route).toMatchObject({ requestedModel: 'DeepSeek', exposedId: 'DeepSeek', isAlias: true, aliasUsed: 'DeepSeek', pinned: false });
    expect(route!.candidates.map((c) => [c.provider.id, c.model.upstreamId])).toEqual([
      ['primary-flaky', 'resilient-model'],
      ['anthropic', 'claude-mock'],
      ['my-local-vllm', 'qwen-local'],
    ]);
    const models = await fetch(`${base}/v1/models`, { headers: CLIENT }).then((r) => r.json()) as any;
    const ids = models.data.map((m: any) => m.id);
    expect(ids.filter((id: string) => id === 'DeepSeek')).toHaveLength(1);
    const directory = await fetch(`${base}/admin/api/models`, { headers: ADMIN }).then((r) => r.json()) as any;
    const alias = directory.models.find((m: any) => m.id === 'DeepSeek');
    expect(alias).toMatchObject({
      isAlias: true,
      aliasTargets: ['primary-flaky/resilient-model', 'anthropic/claude-mock', 'my-local-vllm/qwen-local'],
    });
    expect(alias.sources.map((s: any) => [s.providerId, s.modelId, s.priority])).toEqual([
      ['primary-flaky', 'resilient-model', 100],
      ['anthropic', 'claude-mock', 90],
      ['my-local-vllm', 'qwen-local', 50],
    ]);
    expect(alias.conflict).toBe(false);
  });

  it('routes one client model name through group candidates and automatically falls back to the next named model on upstream failure', async () => {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { ...CLIENT, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'DeepSeek', messages: [{ role: 'user', content: 'same alias, multiple real models' }] }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.choices[0].message.content).toContain('Hello from mock Anthropic');
    const requestId = response.headers.get('x-request-id');
    let log: any;
    for (let i = 0; i < 30; i++) {
      const row = runtime.db.db.prepare('SELECT id FROM requests WHERE request_id = ?').get(requestId) as { id: number } | undefined;
      if (row) { log = runtime.db.getLog(row.id); break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(log).toMatchObject({ requestedModel: 'DeepSeek', aliasUsed: 'DeepSeek', providerId: 'anthropic', resolvedModel: 'claude-mock', statusCode: 200, outcome: 'success' });
    expect(log.attempts.map((a: any) => a.providerId)).toEqual(['primary-flaky', 'anthropic']);
    expect(log.attempts[0]).toMatchObject({ ok: false, statusCode: 503 });
    // Weighted/unified existing aliases keep working alongside grouped aliases.
    const legacy = runtime.getRouter().resolveModel('fast-local');
    expect(legacy).toMatchObject({ isAlias: true, aliasUsed: 'fast-local' });
    expect(legacy!.candidates[0]).toMatchObject({ provider: { id: 'my-local-vllm' }, model: { upstreamId: 'qwen-local' } });
  });

  it('rejects invalid alias groups while allowing valid many-to-one arrays to be persisted and hot-reloaded through the admin config API', async () => {
    const doc = await fetch(`${base}/admin/api/config-document`, { headers: ADMIN }).then((r) => r.json()) as any;
    expect(doc.document.model_aliases.DeepSeek).toEqual(['primary-flaky/resilient-model', 'anthropic/claude-mock', 'my-local-vllm/qwen-local']);
    const next = structuredClone(doc.document);
    next.model_aliases.DeepSeek = ['anthropic/claude-mock', 'my-local-vllm/qwen-local'];
    const put = await fetch(`${base}/admin/api/config-document`, { method: 'PUT', headers: { ...ADMIN, 'content-type': 'application/json' }, body: JSON.stringify({ document: next, expectedVersion: doc.version }) });
    expect(put.status).toBe(200);
    const route = runtime.getRouter().resolveModel('DeepSeek');
    expect(route!.candidates.map((c) => [c.provider.id, c.model.upstreamId])).toEqual([
      ['anthropic', 'claude-mock'],
      ['my-local-vllm', 'qwen-local'],
    ]);
    const bad = structuredClone(next);
    bad.model_aliases.DeepSeek = [];
    const rejected = await fetch(`${base}/admin/api/config-document`, { method: 'PUT', headers: { ...ADMIN, 'content-type': 'application/json' }, body: JSON.stringify({ document: bad, expectedVersion: doc.version + 1 }) });
    expect(rejected.status).toBe(400);
    expect(JSON.stringify(await rejected.json())).toContain('DeepSeek');
  });
});
