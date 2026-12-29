import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createRuntime, type GatewayRuntime } from '../src/app.js';
import { makeTempDir, makeTestConfig, startMockWorld, type MockWorld } from './helpers.js';

let world: MockWorld;
let runtime: GatewayRuntime;
let base: string;
let tmp: string;
let configPath: string;
let originalModelsUrl: string | undefined;
let originalUseV2: string | undefined;
const AUTH_O = { Authorization: 'Bearer gw-test-key' };
const AUTH_A = { 'x-api-key': 'gw-test-key', 'anthropic-version': '2023-06-01' };
const ADMIN = { 'x-admin-key': 'admin-test-key' };

async function call(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  return fetch(`${base}${pathname}`, { method: options.method ?? (body === undefined ? 'GET' : 'POST'), headers, body });
}
async function jsonCall(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<{ status: number; headers: Headers; body: any }> {
  const response = await call(pathname, options);
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, headers: response.headers, body };
}
async function adminGet(pathname: string): Promise<any> {
  const r = await jsonCall(pathname, { headers: ADMIN });
  if (r.status !== 200) throw new Error(`Admin GET ${pathname} -> ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
}
async function logFor(response: Response): Promise<any> {
  const requestId = response.headers.get('x-request-id');
  expect(requestId).toBeTruthy();
  for (let i = 0; i < 30; i++) {
    const row = runtime.db.db.prepare('SELECT id FROM requests WHERE request_id = ?').get(requestId) as { id: number } | undefined;
    if (row) return runtime.db.getLog(row.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Log not found for ${requestId}`);
}
function parseSse(text: string): Array<{ event: string; data: any; raw: string }> {
  return text.split(/\n\n/).filter((block) => block.trim() !== '').map((block) => {
    let event = '';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    const dataText = dataLines.join('\n');
    let data: any = dataText;
    if (dataText && dataText !== '[DONE]') { try { data = JSON.parse(dataText); } catch { /* keep text */ } }
    return { event, data, raw: block };
  });
}
function chatText(sse: string): string {
  return parseSse(sse).filter((e) => e.data && e.data !== '[DONE]' && e.data.choices?.[0]?.delta?.content).map((e) => e.data.choices[0].delta.content).join('');
}
function chatReasoning(sse: string): string {
  return parseSse(sse).filter((e) => e.data && e.data !== '[DONE]' && e.data.choices?.[0]?.delta?.reasoning_content).map((e) => e.data.choices[0].delta.reasoning_content).join('');
}

beforeAll(async () => {
  originalModelsUrl = process.env.MODELS_DEV_URL;
  originalUseV2 = process.env.USE_MODELS_DEV_V2;
  world = await startMockWorld();
  tmp = await makeTempDir();
  configPath = path.join(tmp, 'config.yaml');
  await fs.writeFile(configPath, makeTestConfig(world.baseUrl), 'utf8');
  process.env.MODELS_DEV_URL = `${world.baseUrl}/api.json`;
  delete process.env.USE_MODELS_DEV_V2;
  delete process.env.INCLUDE_PROVIDERS;
  runtime = await createRuntime({ configPath, watchConfig: false, logger: false });
  await runtime.adminAuth.setup('admin-test-key');
  await runtime.app.listen({ host: '127.0.0.1', port: 0 });
  const address = runtime.app.server.address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await runtime?.close();
  await world?.close();
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  if (originalModelsUrl === undefined) delete process.env.MODELS_DEV_URL; else process.env.MODELS_DEV_URL = originalModelsUrl;
  if (originalUseV2 === undefined) delete process.env.USE_MODELS_DEV_V2; else process.env.USE_MODELS_DEV_V2 = originalUseV2;
});

describe('catalog, model union and authentication', () => {
  it('serves the merged enabled model union in OpenAI format without calling upstream /v1/models', async () => {
    const { status, body } = await jsonCall('/v1/models', { headers: AUTH_O });
    expect(status).toBe(200);
    expect(body.object).toBe('list');
    const ids = body.data.map((m: any) => m.id);
    for (const id of ['gpt-mock', 'gpt-alt', 'gpt-error-400', 'claude-mock', 'claude-overloaded', 'qwen-local', 'free-local', 'resilient-model', 'resp-mock', 'fast-local', 'team-model', 'pinned-gpt']) {
      expect(ids, `missing ${id}`).toContain(id);
    }
    expect(ids).not.toContain('embed-mock');
    const gpt = body.data.find((m: any) => m.id === 'gpt-mock');
    expect(gpt).toMatchObject({ id: 'gpt-mock', object: 'model', owned_by: 'openai' });
    expect(gpt.context_window).toBe(128000);
    const alias = body.data.find((m: any) => m.id === 'fast-local');
    expect(alias.owned_by).toBe('my-local-vllm');
    // Colliding model IDs expose provider-qualified pinned IDs as well as the prioritized bare ID.
    expect(ids).toContain('primary-flaky/resilient-model');
    expect(ids).toContain('backup-solid/resilient-model');
    const resilient = body.data.find((m: any) => m.id === 'resilient-model');
    expect(resilient.owned_by).toBe('gateway');
    expect(world.calls.filter((c) => c.method === 'GET' && c.url.includes('/models'))).toHaveLength(0);
  });

  it('returns the Anthropic model-list envelope on the same path when Anthropic headers are used', async () => {
    const { status, body } = await jsonCall('/v1/models', { headers: AUTH_A });
    expect(status).toBe(200);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.has_more).toBe(false);
    expect(body.first_id).toBe(body.data[0].id);
    expect(body.last_id).toBe(body.data[body.data.length - 1].id);
    for (const model of body.data) {
      expect(model.type).toBe('model');
      expect(typeof model.display_name).toBe('string');
      expect(Number.isNaN(Date.parse(model.created_at))).toBe(false);
      expect(model).not.toHaveProperty('object');
    }
    const explicit = await jsonCall('/anthropic/v1/models', { headers: AUTH_O });
    expect(explicit.status).toBe(200);
    expect(explicit.body.data[0].type).toBe('model');
    const openaiExplicit = await jsonCall('/openai/v1/models', { headers: AUTH_A });
    expect(openaiExplicit.body.object).toBe('list');
  });

  it('requires a gateway key and returns protocol-native 401 envelopes', async () => {
    const openai = await jsonCall('/v1/chat/completions', { headers: { Authorization: 'Bearer wrong' }, body: { model: 'gpt-mock', messages: [] } });
    expect(openai.status).toBe(401);
    expect(openai.body).toMatchObject({ error: { type: 'authentication_error', code: 'invalid_gateway_key' } });
    const anthropic = await jsonCall('/v1/messages', { headers: { 'x-api-key': 'wrong', 'anthropic-version': '2023-06-01' }, body: { model: 'claude-mock', max_tokens: 10, messages: [] } });
    expect(anthropic.status).toBe(401);
    expect(anthropic.body).toMatchObject({ type: 'error', error: { type: 'authentication_error' } });
    expect(anthropic.body.error).not.toHaveProperty('code');
    // Either header style with a valid gateway key is accepted on both families.
    const viaBearer = await jsonCall('/v1/models', { headers: { Authorization: 'Bearer gw-second-key' } });
    expect(viaBearer.status).toBe(200);
    const viaXApiKey = await jsonCall('/v1/models', { headers: { 'x-api-key': 'gw-second-key' } });
    expect(viaXApiKey.status).toBe(200);
    expect(viaXApiKey.body.data[0].type).toBe('model');
  });

  it('exposes dedicated per-provider endpoints pinned to that provider only', async () => {
    const models = await adminGet('/admin/api/catalog/providers/openai');
    expect(models.models.map((m: any) => m.id)).toContain('gpt-mock');
    const localOnly = await jsonCall('/p/my-local-vllm/v1/models', { headers: AUTH_O });
    expect(localOnly.status).toBe(200);
    expect(localOnly.body.data.map((m: any) => m.id).sort()).toEqual(['free-local', 'qwen-local']);
    const forbiddenModel = await jsonCall('/p/my-local-vllm/v1/chat/completions', { headers: AUTH_O, body: { model: 'gpt-mock', messages: [{ role: 'user', content: 'hi' }] } });
    expect(forbiddenModel.status).toBe(404);
    expect(forbiddenModel.body.error.code).toBe('model_not_found');
    const ok = await jsonCall('/p/my-local-vllm/v1/chat/completions', { headers: AUTH_O, body: { model: 'qwen-local', messages: [{ role: 'user', content: 'hi local' }] } });
    expect(ok.status).toBe(200);
    const log = await logFor((await call('/p/my-local-vllm/v1/chat/completions', { headers: AUTH_O, body: { model: 'qwen-local', messages: [{ role: 'user', content: 'hi again' }] } })));
    expect(log.surface).toBe('provider');
    expect(log.providerId).toBe('my-local-vllm');
    // Dedicated Anthropic base URL: SDK appends /v1/messages.
    const anthropicDedicated = await jsonCall('/p/anthropic/v1/messages', { headers: AUTH_A, body: { model: 'claude-mock', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] } });
    expect(anthropicDedicated.status).toBe(200);
    expect(anthropicDedicated.body.type).toBe('message');
    // Directly pinning the lower-priority backup skips the flaky primary.
    const before = world.calls.filter((c) => c.url.startsWith('/flaky/')).length;
    const direct = await jsonCall('/p/backup-solid/v1/chat/completions', { headers: AUTH_O, body: { model: 'resilient-model', messages: [{ role: 'user', content: 'direct backup' }] } });
    expect(direct.status).toBe(200);
    expect(world.calls.filter((c) => c.url.startsWith('/flaky/')).length).toBe(before);
  });
});

describe('OpenAI Chat and Anthropic native routing', () => {
  it('routes OpenAI Chat to an OpenAI-compatible upstream and logs detailed metering without content', async () => {
    const promptMarker = 'PROMPT_SECRET_MARKER_9f31';
    const response = await call('/v1/chat/completions', {
      headers: { ...AUTH_O, 'User-Agent': 'WorkBuddy/3.1.4 (Windows; x64)', 'x-workbuddy-workspace': 'team-alpha', 'x-session-id': 'wb-session-7', 'x-auth-token': 'must-not-be-logged' },
      body: { model: 'gpt-mock', messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: promptMarker }], temperature: 0.2 },
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(promptMarker);
    const body = JSON.parse(text);
    expect(body).toMatchObject({ object: 'chat.completion', model: 'gpt-mock', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Hello from mock OpenAI.' } }] });
    expect(body.usage).toMatchObject({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
    const upstream = world.calls.at(-1)!;
    expect(upstream.url).toBe('/v1/chat/completions');
    expect(upstream.headers.authorization).toBe('Bearer up-openai-secret');
    expect(upstream.body.model).toBe('gpt-mock');
    const log = await logFor(response);
    expect(log).toMatchObject({
      clientProtocol: 'openai-chat', surface: 'gateway', providerId: 'openai', resolvedModel: 'gpt-mock', upstreamProtocol: 'openai',
      requestedModel: 'gpt-mock', statusCode: 200, outcome: 'success', stream: false, inputTokens: 100, outputTokens: 20,
      cacheReadTokens: 10, reasoningTokens: 0, totalTokens: 120, pricingStatus: 'estimated', attemptsCount: 1,
      clientName: 'WorkBuddy', clientVersion: '3.1.4', userAgent: 'WorkBuddy/3.1.4 (Windows; x64)', clientIp: '127.0.0.1',
    });
    expect(log.clientMeta).toMatchObject({ 'x-workbuddy-workspace': 'team-alpha', 'x-session-id': 'wb-session-7' });
    expect(log.clientMeta).not.toHaveProperty('x-auth-token');
    expect(log.clientMeta).not.toHaveProperty('authorization');
    expect(log.costUsd).toBeCloseTo(0.000345, 9);
    expect(log.attempts[0]).toMatchObject({ providerId: 'openai', ok: true, statusCode: 200 });
    const stored = JSON.stringify(log);
    expect(stored).not.toContain(promptMarker);
    expect(stored).not.toContain('Be terse');
    expect(stored).not.toContain('up-openai-secret');
    expect(stored).not.toContain('gw-test-key');
    expect(stored).not.toContain('must-not-be-logged');
    expect(Object.keys(log)).not.toContain('messages');
    expect(Object.keys(log)).not.toContain('requestBody');
  });

  it('logs DeepSeek Harness from its application UA instead of the OpenAI Stainless SDK headers', async () => {
    const ua = 'deepseek-harness/0.4.0-rc.2 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/desktop';
    const response = await call('/v1/chat/completions', {
      headers: {
        ...AUTH_O, 'User-Agent': ua,
        'x-stainless-lang': 'js', 'x-stainless-package-version': '6.21.0', 'x-stainless-runtime': 'node',
      },
      body: { model: 'gpt-mock', messages: [{ role: 'user', content: 'identify this client' }] },
    });
    expect(response.status).toBe(200);
    const log = await logFor(response);
    expect(log).toMatchObject({ clientName: 'DeepSeek Harness', clientVersion: '0.4.0-rc.2', userAgent: ua });
    expect(log.clientMeta).toMatchObject({ 'x-stainless-lang': 'js', 'x-stainless-package-version': '6.21.0' });
    expect(JSON.stringify(log)).not.toContain('gw-test-key');
  });

  it('resolves aliases, provider-qualified pins and free pricing', async () => {
    const alias = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'fast-local', messages: [{ role: 'user', content: 'alias' }] } });
    expect(alias.status).toBe(200);
    const aliasLog = await logFor(alias);
    expect(aliasLog).toMatchObject({ requestedModel: 'fast-local', resolvedModel: 'qwen-local', providerId: 'my-local-vllm', aliasUsed: 'fast-local', pricingStatus: 'estimated' });
    expect(aliasLog.costUsd).toBeCloseTo(0.000032, 9);
    const pinned = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'pinned-gpt', messages: [{ role: 'user', content: 'alias pinned' }] } });
    const pinLog = await logFor(pinned);
    expect(pinLog).toMatchObject({ requestedModel: 'pinned-gpt', resolvedModel: 'gpt-alt', providerId: 'openai', aliasUsed: 'pinned-gpt' });
    expect(pinLog.costUsd).toBeCloseTo(90 * 1 / 1e6 + 10 * 1 / 1e6 + 20 * 4 / 1e6, 9);
    const free = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'free-local', messages: [{ role: 'user', content: 'free' }] } });
    const freeLog = await logFor(free);
    expect(freeLog.pricingStatus).toBe('free');
    expect(freeLog.costUsd).toBe(0);
    // Qualified collision ID pins the requested provider.
    const qualified = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'backup-solid/resilient-model', messages: [{ role: 'user', content: 'qualified' }] } });
    expect(qualified.status).toBe(200);
    const qualifiedLog = await logFor(qualified);
    expect(qualifiedLog).toMatchObject({ requestedModel: 'backup-solid/resilient-model', resolvedModel: 'resilient-model', providerId: 'backup-solid', upstreamProtocol: 'openai' });
  });

  it('routes Anthropic Messages natively and logs normalized cache-aware usage and cost', async () => {
    const marker = 'ANTHROPIC_PROMPT_MARKER_77aa';
    const response = await call('/v1/messages', { headers: AUTH_A, body: { model: 'claude-mock', max_tokens: 256, system: 'System prompt.', messages: [{ role: 'user', content: marker }] } });
    expect(response.status).toBe(200);
    const body: any = JSON.parse(await response.text());
    expect(body).toMatchObject({ id: 'msg_mock', type: 'message', role: 'assistant', model: 'claude-mock', stop_reason: 'end_turn', stop_sequence: null });
    expect(body.content).toEqual([{ type: 'text', text: 'Hello from mock Anthropic.' }]);
    expect(body.usage).toMatchObject({ input_tokens: 80, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 });
    const upstream = world.calls.at(-1)!;
    expect(upstream.url).toBe('/anthropic/v1/messages');
    expect(upstream.headers['x-api-key']).toBe('up-anthropic-secret');
    expect(upstream.headers.authorization).toBeUndefined();
    expect(upstream.headers['anthropic-version']).toBeTruthy();
    expect(upstream.body.model).toBe('claude-mock');
    const log = await logFor(response);
    expect(log).toMatchObject({
      clientProtocol: 'anthropic', providerId: 'anthropic', resolvedModel: 'claude-mock', upstreamProtocol: 'anthropic',
      statusCode: 200, outcome: 'success', inputTokens: 95, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 5,
      totalTokens: 125, pricingStatus: 'estimated', ttftMs: null,
    });
    expect(log.costUsd).toBeCloseTo(0.00071175, 9);
    expect(log.inputCostUsd).toBeCloseTo(80 * 3 / 1e6, 12);
    expect(log.outputCostUsd).toBeCloseTo(30 * 15 / 1e6, 12);
    expect(log.cacheReadCostUsd).toBeCloseTo(10 * 0.3 / 1e6, 12);
    expect(log.cacheWriteCostUsd).toBeCloseTo(5 * 3.75 / 1e6, 12);
    expect(JSON.stringify(log)).not.toContain(marker);
    expect(JSON.stringify(log)).not.toContain('up-anthropic-secret');
  });
});

describe('cross-protocol non-streaming conversion', () => {
  it('translates OpenAI Chat request/response to an Anthropic upstream including system, tools and reasoning', async () => {
    const body = {
      model: 'claude-mock',
      messages: [{ role: 'system', content: 'Route carefully.' }, { role: 'user', content: 'Think and answer.' }],
      reasoning_effort: 'high',
      tools: [{ type: 'function', function: { name: 'get_weather', description: 'Weather lookup', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
    };
    const response = await call('/v1/chat/completions', { headers: AUTH_O, body });
    expect(response.status).toBe(200);
    const result: any = JSON.parse(await response.text());
    expect(result.object).toBe('chat.completion');
    expect(result.model).toBe('claude-mock');
    expect(result.choices[0].finish_reason).toBe('tool_calls');
    expect(result.choices[0].message.reasoning_content).toBe('Mock Anthropic thinking.');
    expect(result.choices[0].message.tool_calls[0]).toMatchObject({ type: 'function', function: { name: 'get_weather' } });
    expect(JSON.parse(result.choices[0].message.tool_calls[0].function.arguments)).toEqual({ city: 'Shanghai' });
    expect(result.usage).toMatchObject({ prompt_tokens: 95, completion_tokens: 30, total_tokens: 125 });
    expect(result.usage.prompt_tokens_details.cached_tokens).toBe(10);
    const upstream = world.calls.at(-1)!;
    expect(upstream.url).toBe('/anthropic/v1/messages');
    expect(upstream.headers['x-api-key']).toBe('up-anthropic-secret');
    expect(upstream.body).toMatchObject({ model: 'claude-mock', system: 'Route carefully.', stream: false });
    expect(upstream.body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(upstream.body.max_tokens).toBeGreaterThan(8192);
    expect(upstream.body.temperature).toBeUndefined();
    expect(upstream.body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Think and answer.' }] }]);
    expect(upstream.body.tools).toEqual([{ name: 'get_weather', description: 'Weather lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]);
    const log = await logFor(response);
    expect(log).toMatchObject({ clientProtocol: 'openai-chat', providerId: 'anthropic', upstreamProtocol: 'anthropic', resolvedModel: 'claude-mock', inputTokens: 95, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 5, statusCode: 200, outcome: 'success' });
    expect(log.costUsd).toBeCloseTo(0.00071175, 9);
  });

  it('translates Chat text and tool-result history into Anthropic Messages', async () => {
    const body = {
      model: 'claude-mock',
      messages: [
        { role: 'user', content: 'What is the weather?' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_hist_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } }] },
        { role: 'tool', tool_call_id: 'call_hist_1', content: 'Sunny 26C' },
        { role: 'user', content: 'Thanks, summarize it.' },
      ],
    };
    const response = await call('/v1/chat/completions', { headers: AUTH_O, body });
    expect(response.status).toBe(200);
    const upstream = world.calls.at(-1)!;
    expect(upstream.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'What is the weather?' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_hist_1', name: 'get_weather', input: { city: 'Shanghai' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_hist_1', content: 'Sunny 26C' }, { type: 'text', text: 'Thanks, summarize it.' }] },
    ]);
    const result: any = JSON.parse(await response.text());
    expect(result.choices[0].message.content).toBe('Hello from mock Anthropic.');
  });

  it('translates Anthropic Messages (thinking + tool use) into OpenAI Chat upstream and back', async () => {
    const body = {
      model: 'gpt-mock',
      max_tokens: 1024,
      system: [{ type: 'text', text: 'You are precise.' }],
      thinking: { type: 'enabled', budget_tokens: 2048 },
      tools: [{ name: 'get_weather', description: 'Weather lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Look up Shanghai.' }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'Earlier thought', signature: 'sig_hist' }, { type: 'tool_use', id: 'toolu_hist', name: 'get_weather', input: { city: 'Shanghai' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_hist', content: [{ type: 'text', text: 'Sunny' }] }] },
      ],
    };
    const response = await call('/v1/messages', { headers: AUTH_A, body });
    expect(response.status).toBe(200);
    const result: any = JSON.parse(await response.text());
    expect(result).toMatchObject({ type: 'message', role: 'assistant', model: 'gpt-mock', stop_reason: 'tool_use' });
    expect(result.content[0]).toMatchObject({ type: 'thinking', thinking: 'Mock reasoning.' });
    expect(result.content[1]).toMatchObject({ type: 'tool_use', name: 'get_weather', input: { city: 'Shanghai' } });
    expect(result.usage).toEqual({ input_tokens: 90, output_tokens: 20, cache_read_input_tokens: 10 });
    const upstream = world.calls.at(-1)!;
    expect(upstream.url).toBe('/v1/chat/completions');
    expect(upstream.headers.authorization).toBe('Bearer up-openai-secret');
    expect(upstream.body.model).toBe('gpt-mock');
    expect(upstream.body.reasoning_effort).toBe('low');
    expect(upstream.body.messages).toEqual([
      { role: 'system', content: 'You are precise.' },
      { role: 'user', content: 'Look up Shanghai.' },
      { role: 'assistant', content: null, reasoning_content: 'Earlier thought', tool_calls: [{ id: 'toolu_hist', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } }] },
      { role: 'tool', tool_call_id: 'toolu_hist', content: 'Sunny' },
    ]);
    expect(upstream.body.tools).toEqual([{ type: 'function', function: { name: 'get_weather', description: 'Weather lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }]);
    const log = await logFor(response);
    expect(log).toMatchObject({ clientProtocol: 'anthropic', providerId: 'openai', upstreamProtocol: 'openai', inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, reasoningTokens: 7, outcome: 'success' });
    expect(log.costUsd).toBeCloseTo(0.000345, 9);
  });

  it('routes to the OpenAI Responses API and converts to Chat/Anthropic shapes', async () => {
    // Native Responses client -> native responses upstream.
    const native = await call('/v1/responses', { headers: AUTH_O, body: { model: 'resp-mock', input: 'Say hi', reasoning: { effort: 'high' } } });
    expect(native.status).toBe(200);
    const nativeBody: any = JSON.parse(await native.text());
    expect(nativeBody).toMatchObject({ id: 'resp_mock', object: 'response', status: 'completed', model: 'resp-mock' });
    expect(nativeBody.output.some((i: any) => i.type === 'reasoning')).toBe(true);
    expect(nativeBody.output.some((i: any) => i.type === 'message' && i.content[0].text === 'Hello from mock Responses.')).toBe(true);
    const nativeLog = await logFor(native);
    expect(nativeLog).toMatchObject({ clientProtocol: 'openai-responses', providerId: 'resp-up', upstreamProtocol: 'openai-responses', inputTokens: 60, outputTokens: 20, cacheReadTokens: 5, reasoningTokens: 4, totalTokens: 80 });
    expect(nativeLog.costUsd).toBeCloseTo(0.0001355, 10);
    // Chat client -> Responses upstream.
    const chat = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'resp-mock', reasoning_effort: 'high', messages: [{ role: 'system', content: 'Be helpful.' }, { role: 'user', content: 'Say hi' }] } });
    expect(chat.status).toBe(200);
    const chatBody: any = JSON.parse(await chat.text());
    expect(chatBody.choices[0].message.content).toBe('Hello from mock Responses.');
    expect(chatBody.choices[0].message.reasoning_content).toBe('Mock Responses reasoning.');
    expect(chatBody.usage).toMatchObject({ prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 });
    const responsUpstream = world.calls.at(-1)!;
    expect(responsUpstream.url).toBe('/responses/v1/responses');
    expect(responsUpstream.headers.authorization).toBe('Bearer local-key');
    expect(responsUpstream.body).toMatchObject({ model: 'resp-mock', instructions: 'Be helpful.', stream: false, store: false });
    expect(responsUpstream.body.reasoning).toMatchObject({ effort: 'high' });
    expect(responsUpstream.body.input).toEqual([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hi' }] }]);
    const chatLog = await logFor(chat);
    expect(chatLog).toMatchObject({ providerId: 'resp-up', upstreamProtocol: 'openai-responses', inputTokens: 60, outputTokens: 20, cacheReadTokens: 5, reasoningTokens: 4 });
    expect(chatLog.costUsd).toBeCloseTo(0.0001355, 10);
    // Anthropic client -> Responses upstream with thinking.
    const claude = await call('/v1/messages', { headers: AUTH_A, body: { model: 'resp-mock', max_tokens: 1024, thinking: { type: 'enabled', budget_tokens: 4096 }, messages: [{ role: 'user', content: 'Reason about this.' }] } });
    expect(claude.status).toBe(200);
    const claudeBody: any = JSON.parse(await claude.text());
    expect(claudeBody.stop_reason).toBe('end_turn');
    expect(claudeBody.content[0]).toMatchObject({ type: 'thinking', thinking: 'Mock Responses reasoning.' });
    expect(claudeBody.content[1]).toEqual({ type: 'text', text: 'Hello from mock Responses.' });
    expect(claudeBody.usage).toMatchObject({ input_tokens: 55, output_tokens: 20, cache_read_input_tokens: 5 });
    // Responses client -> Anthropic upstream.
    const responsesToClaude = await call('/v1/responses', { headers: AUTH_O, body: { model: 'claude-mock', instructions: 'Use tools wisely.', input: 'Weather?', reasoning: { effort: 'high' }, tools: [{ type: 'function', name: 'get_weather', description: 'Weather', parameters: { type: 'object' } }] } });
    expect(responsesToClaude.status).toBe(200);
    const rtoc: any = JSON.parse(await responsesToClaude.text());
    expect(rtoc).toMatchObject({ object: 'response', status: 'completed', model: 'claude-mock' });
    expect(rtoc.output.some((i: any) => i.type === 'reasoning')).toBe(true);
    expect(rtoc.output.some((i: any) => i.type === 'function_call' && i.name === 'get_weather')).toBe(true);
    expect(rtoc.usage).toMatchObject({ input_tokens: 95, output_tokens: 30, total_tokens: 125 });
    const anthropicUpstream = world.calls.at(-1)!;
    expect(anthropicUpstream.url).toBe('/anthropic/v1/messages');
    expect(anthropicUpstream.body).toMatchObject({ model: 'claude-mock', system: 'Use tools wisely.', stream: false });
    expect(anthropicUpstream.body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(anthropicUpstream.body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Weather?' }] }]);
    const rtocLog = await logFor(responsesToClaude);
    expect(rtocLog).toMatchObject({ clientProtocol: 'openai-responses', providerId: 'anthropic', upstreamProtocol: 'anthropic', inputTokens: 95, outputTokens: 30 });
    // Stateful Responses features cannot be converted to another protocol, but native passthrough is allowed.
    const rejected = await jsonCall('/v1/responses', { headers: AUTH_O, body: { model: 'claude-mock', previous_response_id: 'resp_previous', input: 'Continue' } });
    expect(rejected.status).toBe(400);
    expect(rejected.body).toMatchObject({ error: { type: 'invalid_request_error', code: 'unsupported_responses_state' } });
    const passthrough = await jsonCall('/v1/responses', { headers: AUTH_O, body: { model: 'resp-mock', previous_response_id: 'resp_mock', input: 'Continue' } });
    expect(passthrough.status).toBe(200);
    expect(world.calls.at(-1)!.body.previous_response_id).toBe('resp_mock');
  });
});

describe('streaming SSE and cross-protocol stream translation', () => {
  it('streams native OpenAI Chat, injects upstream usage accounting and hides the synthetic usage chunk', async () => {
    const response = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'gpt-mock', stream: true, messages: [{ role: 'user', content: 'stream please' }] } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const sse = await response.text();
    expect(chatText(sse)).toBe('Hello from mock OpenAI.');
    expect(sse.trim().endsWith('data: [DONE]')).toBe(true);
    const events = parseSse(sse).filter((e) => e.data !== '[DONE]');
    expect(events.some((e) => e.data.choices?.length === 0 && e.data.usage)).toBe(false);
    expect(events.at(-1)?.data.choices[0].finish_reason).toBe('stop');
    expect(world.calls.at(-1)!.body.stream_options).toMatchObject({ include_usage: true });
    const log = await logFor(response);
    expect(log).toMatchObject({ stream: true, outcome: 'success', statusCode: 200, inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, totalTokens: 120, pricingStatus: 'estimated' });
    expect(log.ttftMs).not.toBeNull();
    expect(log.ttftMs).toBeGreaterThanOrEqual(0);
    expect(log.latencyMs).toBeGreaterThanOrEqual(log.ttftMs);
    expect(log.costUsd).toBeCloseTo(0.000345, 9);
    // If the client explicitly asks for usage, the usage-only chunk is preserved.
    const withUsage = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'gpt-mock', stream: true, stream_options: { include_usage: true }, reasoning_effort: 'high', messages: [{ role: 'user', content: 'usage please' }] } });
    const sse2 = await withUsage.text();
    expect(chatReasoning(sse2)).toBe('Mock reasoning.');
    expect(chatText(sse2)).toBe('Hello from mock OpenAI.');
    const usageEvent = parseSse(sse2).find((e) => e.data && e.data !== '[DONE]' && e.data.choices?.length === 0);
    expect(usageEvent!.data.usage).toMatchObject({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
    expect(usageEvent!.data.usage.completion_tokens_details.reasoning_tokens).toBe(7);
    const log2 = await logFor(withUsage);
    expect(log2.reasoningTokens).toBe(7);
  });

  it('streams native Anthropic raw SSE with thinking blocks, signature and usage logging', async () => {
    const response = await call('/v1/messages', { headers: { ...AUTH_A, 'anthropic-beta': 'interleaved-thinking-2025-05-14' }, body: { model: 'claude-mock', max_tokens: 2048, stream: true, thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [{ role: 'user', content: 'Think and stream.' }] } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const sse = await response.text();
    const events = parseSse(sse);
    expect(events.map((e) => e.event)).toEqual(expect.arrayContaining(['message_start', 'content_block_start', 'content_block_delta', 'message_delta', 'message_stop']));
    expect(events.some((e) => e.data.delta?.type === 'thinking_delta')).toBe(true);
    expect(events.some((e) => e.data.delta?.type === 'signature_delta' && e.data.delta.signature === 'sig_mock')).toBe(true);
    expect(events.some((e) => e.data.delta?.type === 'text_delta' && e.data.delta.text.includes('mock Anthropic'))).toBe(true);
    const upstream = world.calls.at(-1)!;
    expect(upstream.headers['anthropic-beta']).toContain('interleaved-thinking-2025-05-14');
    expect(upstream.body.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
    const log = await logFor(response);
    expect(log).toMatchObject({ clientProtocol: 'anthropic', stream: true, providerId: 'anthropic', upstreamProtocol: 'anthropic', inputTokens: 95, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 5, totalTokens: 125, outcome: 'success' });
    expect(log.ttftMs).not.toBeNull();
    expect(log.costUsd).toBeCloseTo(0.00071175, 9);
  });

  it('streams Chat -> Anthropic upstream, translating thinking blocks into reasoning_content', async () => {
    const response = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'claude-mock', stream: true, reasoning_effort: 'high', messages: [{ role: 'user', content: 'Think then stream.' }] } });
    expect(response.status).toBe(200);
    const sse = await response.text();
    expect(chatReasoning(sse)).toBe('Mock Anthropic thinking.');
    expect(chatText(sse)).toBe('Hello from mock Anthropic.');
    const events = parseSse(sse).filter((e) => e.data !== '[DONE]');
    expect(events[0]!.data.choices[0].delta).toMatchObject({ role: 'assistant' });
    expect(events.at(-1)?.data.choices[0].finish_reason).toBe('stop');
    expect(sse.trim().endsWith('data: [DONE]')).toBe(true);
    expect(sse).not.toContain('sig_mock');
    const upstream = world.calls.at(-1)!;
    expect(upstream.url).toBe('/anthropic/v1/messages');
    expect(upstream.body.stream).toBe(true);
    expect(upstream.body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    const log = await logFor(response);
    expect(log).toMatchObject({ clientProtocol: 'openai-chat', providerId: 'anthropic', upstreamProtocol: 'anthropic', stream: true, inputTokens: 95, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 5, outcome: 'success' });
    expect(log.ttftMs).not.toBeNull();
    expect(log.costUsd).toBeCloseTo(0.00071175, 9);
  });

  it('streams Chat -> Anthropic upstream tool use as OpenAI function-calling deltas', async () => {
    const response = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'claude-mock', stream: true, messages: [{ role: 'user', content: 'Weather?' }], tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }] } });
    expect(response.status).toBe(200);
    const sse = await response.text();
    const events = parseSse(sse).filter((e) => e.data !== '[DONE]');
    const toolChunks = events.filter((e) => e.data.choices?.[0]?.delta?.tool_calls).map((e) => e.data.choices[0].delta.tool_calls[0]);
    expect(toolChunks[0]).toMatchObject({ index: 0, type: 'function', function: { name: 'get_weather', arguments: '' } });
    const args = toolChunks.map((c) => c.function?.arguments ?? '').join('');
    expect(JSON.parse(args)).toEqual({ city: 'Shanghai' });
    expect(events.at(-1)?.data.choices[0].finish_reason).toBe('tool_calls');
    const log = await logFor(response);
    expect(log).toMatchObject({ outcome: 'success', providerId: 'anthropic', upstreamProtocol: 'anthropic', stream: true, inputTokens: 95, outputTokens: 30 });
    expect(log.ttftMs).not.toBeNull();
  });

  it('streams Anthropic -> OpenAI Chat upstream into a complete Anthropic SSE event sequence', async () => {
    const response = await call('/v1/messages', { headers: AUTH_A, body: { model: 'gpt-mock', max_tokens: 1024, stream: true, thinking: { type: 'enabled', budget_tokens: 2048 }, messages: [{ role: 'user', content: 'Think then stream.' }] } });
    expect(response.status).toBe(200);
    const sse = await response.text();
    const events = parseSse(sse);
    expect(events[0]!.event).toBe('message_start');
    expect(events[0]!.data.type).toBe('message_start');
    expect(events[0]!.data.message).toMatchObject({ role: 'assistant', model: 'gpt-mock', content: [], stop_reason: null });
    expect(events.some((e) => e.event === 'content_block_start' && e.data.content_block.type === 'thinking')).toBe(true);
    const thinking = events.filter((e) => e.data.delta?.type === 'thinking_delta').map((e) => e.data.delta.thinking).join('');
    expect(thinking).toBe('Mock reasoning.');
    const text = events.filter((e) => e.data.delta?.type === 'text_delta').map((e) => e.data.delta.text).join('');
    expect(text).toBe('Hello from mock OpenAI.');
    // Separate thinking and text blocks have sequential indices and each is closed.
    const starts = events.filter((e) => e.event === 'content_block_start');
    expect(starts.map((e) => e.data.index)).toEqual([0, 1]);
    expect(events.filter((e) => e.event === 'content_block_stop').map((e) => e.data.index)).toEqual([0, 1]);
    const messageDelta = events.find((e) => e.event === 'message_delta')!;
    expect(messageDelta.data.delta.stop_reason).toBe('end_turn');
    expect(messageDelta.data.usage).toMatchObject({ input_tokens: 90, output_tokens: 20, cache_read_input_tokens: 10 });
    expect(events.at(-1)?.event).toBe('message_stop');
    const upstream = world.calls.at(-1)!;
    expect(upstream.url).toBe('/v1/chat/completions');
    expect(upstream.body.stream).toBe(true);
    expect(upstream.body.reasoning_effort).toBe('low');
    const log = await logFor(response);
    expect(log).toMatchObject({ clientProtocol: 'anthropic', providerId: 'openai', upstreamProtocol: 'openai', stream: true, inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, outcome: 'success' });
    expect(log.ttftMs).not.toBeNull();
    expect(log.costUsd).toBeCloseTo(0.000345, 9);
  });

  it('streams Anthropic tool_use from an OpenAI Chat streaming upstream', async () => {
    const response = await call('/v1/messages', { headers: AUTH_A, body: { model: 'gpt-mock', max_tokens: 512, stream: true, tools: [{ name: 'get_weather', description: 'Weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }], messages: [{ role: 'user', content: 'Weather?' }] } });
    expect(response.status).toBe(200);
    const events = parseSse(await response.text());
    const start = events.find((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
    expect(start).toBeTruthy();
    expect(start!.data.content_block).toMatchObject({ type: 'tool_use', name: 'get_weather' });
    expect(start!.data.content_block.id).toMatch(/^toolu_/);
    const partial = events.filter((e) => e.data.delta?.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
    expect(JSON.parse(partial)).toEqual({ city: 'Shanghai' });
    const delta = events.find((e) => e.event === 'message_delta')!;
    expect(delta.data.delta.stop_reason).toBe('tool_use');
    expect(events.at(-1)?.event).toBe('message_stop');
    const log = await logFor(response);
    expect(log).toMatchObject({ stream: true, outcome: 'success', providerId: 'openai', upstreamProtocol: 'openai' });
    expect(log.ttftMs).not.toBeNull();
  });

  it('streams Responses API natively and across Chat/Anthropic upstreams', async () => {
    // Native Responses streaming passthrough.
    const native = await call('/v1/responses', { headers: AUTH_O, body: { model: 'resp-mock', stream: true, input: 'Say hi', reasoning: { effort: 'high' } } });
    expect(native.status).toBe(200);
    const nativeEvents = parseSse(await native.text());
    expect(nativeEvents.map((e) => e.event)).toEqual(expect.arrayContaining(['response.created', 'response.output_item.added', 'response.reasoning_summary_text.delta', 'response.output_text.delta', 'response.output_item.done', 'response.completed']));
    expect(nativeEvents.filter((e) => e.event === 'response.output_text.delta').map((e) => e.data.delta).join('')).toBe('Hello from mock Responses.');
    const completed = nativeEvents.find((e) => e.event === 'response.completed')!;
    expect(completed.data.response.status).toBe('completed');
    expect(completed.data.response.output.some((i: any) => i.type === 'message')).toBe(true);
    const nativeLog = await logFor(native);
    expect(nativeLog).toMatchObject({ clientProtocol: 'openai-responses', providerId: 'resp-up', upstreamProtocol: 'openai-responses', stream: true, inputTokens: 60, outputTokens: 20, cacheReadTokens: 5, reasoningTokens: 4, outcome: 'success' });
    expect(nativeLog.ttftMs).not.toBeNull();
    expect(nativeLog.costUsd).toBeCloseTo(0.0001355, 10);
    // Chat client streaming from Responses upstream.
    const chatFromResponses = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'resp-mock', stream: true, reasoning_effort: 'high', messages: [{ role: 'user', content: 'Say hi' }] } });
    expect(chatFromResponses.status).toBe(200);
    const chatSse = await chatFromResponses.text();
    expect(chatReasoning(chatSse)).toBe('Mock Responses reasoning.');
    expect(chatText(chatSse)).toBe('Hello from mock Responses.');
    expect(world.calls.at(-1)!.body.stream).toBe(true);
    const chatLog = await logFor(chatFromResponses);
    expect(chatLog).toMatchObject({ stream: true, outcome: 'success', providerId: 'resp-up', upstreamProtocol: 'openai-responses', inputTokens: 60, outputTokens: 20, cacheReadTokens: 5, totalTokens: 80 });
    expect(chatLog.costUsd).toBeCloseTo(0.0001355, 10);
    // Responses client streaming from Anthropic upstream -> standard Responses SSE event lifecycle.
    const responsesFromAnthropic = await call('/v1/responses', { headers: AUTH_O, body: { model: 'claude-mock', stream: true, reasoning: { effort: 'high' }, input: 'Think and stream.' } });
    expect(responsesFromAnthropic.status).toBe(200);
    const generated = parseSse(await responsesFromAnthropic.text());
    const types = generated.map((e) => e.event);
    expect(types[0]).toBe('response.created');
    expect(types).toEqual(expect.arrayContaining(['response.output_item.added', 'response.reasoning_summary_text.delta', 'response.output_text.delta', 'response.output_text.done', 'response.output_item.done', 'response.completed']));
    expect(generated.filter((e) => e.event === 'response.reasoning_summary_text.delta').map((e) => e.data.delta).join('')).toBe('Mock Anthropic thinking.');
    expect(generated.filter((e) => e.event === 'response.output_text.delta').map((e) => e.data.delta).join('')).toBe('Hello from mock Anthropic.');
    const terminal = generated.at(-1)!;
    expect(terminal.event).toBe('response.completed');
    expect(terminal.data.response.status).toBe('completed');
    expect(terminal.data.response.output).toHaveLength(2);
    expect(terminal.data.response.output[0]).toMatchObject({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'Mock Anthropic thinking.' }] });
    expect(terminal.data.response.output[1]).toMatchObject({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello from mock Anthropic.' }] });
    expect(terminal.data.response.usage).toMatchObject({ input_tokens: 95, output_tokens: 30, total_tokens: 125 });
    expect(terminal.data.response.usage.input_tokens_details.cached_tokens).toBe(10);
    const seq = generated.map((e) => e.data.sequence_number);
    expect(seq).toEqual([...seq].sort((a, b) => a - b));
    expect(new Set(seq).size).toBe(seq.length);
    const responsesLog = await logFor(responsesFromAnthropic);
    expect(responsesLog).toMatchObject({ clientProtocol: 'openai-responses', providerId: 'anthropic', upstreamProtocol: 'anthropic', stream: true, outcome: 'success', inputTokens: 95, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 5, totalTokens: 125 });
    expect(responsesLog.ttftMs).not.toBeNull();
    expect(responsesLog.costUsd).toBeCloseTo(0.00071175, 9);
    // Responses client streaming function calls from OpenAI Chat upstream.
    const responsesFromChat = await call('/v1/responses', { headers: AUTH_O, body: { model: 'gpt-mock', stream: true, tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }], input: 'Weather?' } });
    expect(responsesFromChat.status).toBe(200);
    const fcEvents = parseSse(await responsesFromChat.text());
    expect(fcEvents[0]!.event).toBe('response.created');
    const fcAdded = fcEvents.find((e) => e.event === 'response.output_item.added' && e.data.item.type === 'function_call');
    expect(fcAdded!.data.item).toMatchObject({ type: 'function_call', name: 'get_weather' });
    expect(fcEvents.filter((e) => e.event === 'response.function_call_arguments.delta').map((e) => e.data.delta).join('')).toBe('{"city":"Shanghai"}');
    const fcDone = fcEvents.find((e) => e.event === 'response.output_item.done' && e.data.item.type === 'function_call');
    expect(JSON.parse(fcDone!.data.item.arguments)).toEqual({ city: 'Shanghai' });
    const fcTerminal = fcEvents.at(-1)!;
    expect(fcTerminal.event).toBe('response.completed');
    expect(fcTerminal.data.response.output.some((i: any) => i.type === 'function_call' && i.name === 'get_weather')).toBe(true);
    expect(fcTerminal.data.response.usage).toMatchObject({ input_tokens: 100, output_tokens: 20, total_tokens: 120 });
    const fcLog = await logFor(responsesFromChat);
    expect(fcLog).toMatchObject({ clientProtocol: 'openai-responses', providerId: 'openai', upstreamProtocol: 'openai', stream: true, outcome: 'success' });
    expect(fcLog.ttftMs).not.toBeNull();
  });
});

describe('priority failover, cooldowns and protocol-native errors', () => {
  it('fails over from the higher-priority failing provider to the next candidate and records both attempts', async () => {
    const flakyBefore = world.calls.filter((c) => c.url.startsWith('/flaky/')).length;
    const response = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'resilient-model', messages: [{ role: 'user', content: 'please work' }] } });
    expect(response.status).toBe(200);
    const body: any = JSON.parse(await response.text());
    expect(body.choices[0].message.content).toBe('Hello from mock OpenAI.');
    const log = await logFor(response);
    expect(log).toMatchObject({ requestedModel: 'resilient-model', resolvedModel: 'resilient-model', providerId: 'backup-solid', statusCode: 200, outcome: 'success', attemptsCount: 2, inputTokens: 100, outputTokens: 20, pricingStatus: 'estimated' });
    expect(log.costUsd).toBeCloseTo(90 * 1 / 1e6 + 10 * 1 / 1e6 + 20 * 2 / 1e6, 9);
    expect(log.attempts).toHaveLength(2);
    expect(log.attempts[0]).toMatchObject({ providerId: 'primary-flaky', ok: false, statusCode: 503, errorType: 'server_error', errorCode: 'overloaded' });
    expect(log.attempts[1]).toMatchObject({ providerId: 'backup-solid', ok: true, statusCode: 200 });
    expect(world.calls.filter((c) => c.url.startsWith('/flaky/')).length).toBe(flakyBefore + 1);
    // Cooldown makes the next request skip the flaky primary.
    const second = await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'resilient-model', messages: [{ role: 'user', content: 'again' }] } });
    expect(second.status).toBe(200);
    const log2 = await logFor(second);
    expect(log2).toMatchObject({ providerId: 'backup-solid', attemptsCount: 1 });
    expect(world.calls.filter((c) => c.url.startsWith('/flaky/')).length).toBe(flakyBefore + 1);
    const providers = await adminGet('/admin/api/providers');
    const flaky = providers.providers.find((p: any) => p.id === 'primary-flaky');
    expect(flaky.health.attempts).toBeGreaterThanOrEqual(1);
    expect(flaky.health.successes).toBe(0);
    expect(flaky.health.recentErrors[0]).toMatchObject({ statusCode: 503, errorCode: 'overloaded' });
    expect(flaky.health.cooldown).toBeTruthy();
    const backup = providers.providers.find((p: any) => p.id === 'backup-solid');
    expect(backup.health.status).toBe('healthy');
    expect(backup.health.successRate).toBe(1);
  });

  it('returns upstream 4xx errors in native envelopes with status preserved and logs them', async () => {
    const openai = await jsonCall('/v1/chat/completions', { headers: AUTH_O, body: { model: 'gpt-error-400', messages: [{ role: 'user', content: 'bad' }] } });
    expect(openai.status).toBe(400);
    expect(openai.body).toEqual({ error: { message: 'Mock bad request: invalid parameter sample', type: 'invalid_request_error', param: null, code: 'invalid_parameter' } });
    const log = await logFor(await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'gpt-error-400', messages: [{ role: 'user', content: 'bad again' }] } }));
    expect(log).toMatchObject({ statusCode: 400, outcome: 'error', providerId: 'openai', resolvedModel: 'gpt-error-400', errorType: 'invalid_request_error', errorCode: 'invalid_parameter', attemptsCount: 1, costUsd: null });
    expect(log.attempts[0]).toMatchObject({ ok: false, statusCode: 400 });
    // OpenAI upstream error observed through the Anthropic entrypoint is re-enveloped.
    const claude = await jsonCall('/v1/messages', { headers: AUTH_A, body: { model: 'gpt-error-429', max_tokens: 64, messages: [{ role: 'user', content: 'rate limited' }] } });
    expect(claude.status).toBe(429);
    expect(claude.body).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'Mock rate limit exceeded' } });
    const log429 = runtime.db.listLogs({ model: 'gpt-error-429', limit: 1, offset: 0 }).items[0];
    expect(log429).toMatchObject({ statusCode: 429, outcome: 'error', clientProtocol: 'anthropic', providerId: 'openai', upstreamProtocol: 'openai', errorCode: 'rate_limit_exceeded' });
    // Anthropic native overloaded error keeps its Anthropic type.
    const overloaded = await jsonCall('/v1/messages', { headers: AUTH_A, body: { model: 'claude-overloaded', max_tokens: 64, messages: [{ role: 'user', content: 'overloaded?' }] } });
    expect(overloaded.status).toBe(529);
    expect(overloaded.body).toEqual({ type: 'error', error: { type: 'overloaded_error', message: 'Mock Anthropic upstream overloaded' } });
    // Anthropic upstream error observed through OpenAI Chat entrypoint becomes an OpenAI envelope.
    const openaiView = await jsonCall('/v1/chat/completions', { headers: AUTH_O, body: { model: 'claude-overloaded', messages: [{ role: 'user', content: 'overloaded?' }] } });
    expect(openaiView.status).toBe(529);
    expect(openaiView.body).toMatchObject({ error: { message: 'Mock Anthropic upstream overloaded', type: 'server_error', code: 'overloaded', param: null } });
    // Responses upstream 400 passes through with OpenAI envelope.
    const responsesError = await jsonCall('/v1/responses', { headers: AUTH_O, body: { model: 'resp-error-400', input: 'bad' } });
    expect(responsesError.status).toBe(400);
    expect(responsesError.body).toMatchObject({ error: { message: 'Mock Responses bad request', type: 'invalid_request_error', code: 'invalid_parameter' } });
  });

  it('rejects unknown models and malformed requests in the caller protocol and logs the rejection', async () => {
    const openai = await jsonCall('/v1/chat/completions', { headers: AUTH_O, body: { model: 'does-not-exist', messages: [{ role: 'user', content: 'hello' }] } });
    expect(openai.status).toBe(404);
    expect(openai.body).toMatchObject({ error: { type: 'not_found_error', code: 'model_not_found' } });
    const log = await logFor(await call('/v1/chat/completions', { headers: AUTH_O, body: { model: 'does-not-exist', messages: [] } }));
    expect(log).toMatchObject({ requestedModel: 'does-not-exist', providerId: null, resolvedModel: null, statusCode: 404, outcome: 'error', attemptsCount: 0, errorCode: 'model_not_found', inputTokens: null, costUsd: null });
    const anthropic = await jsonCall('/v1/messages', { headers: AUTH_A, body: { model: 'does-not-exist', max_tokens: 10, messages: [] } });
    expect(anthropic.status).toBe(404);
    expect(anthropic.body).toMatchObject({ type: 'error', error: { type: 'not_found_error', message: expect.stringContaining('does-not-exist') } });
    const missingModel = await jsonCall('/v1/messages', { headers: AUTH_A, body: { max_tokens: 10, messages: [] } });
    expect(missingModel.status).toBe(400);
    expect(missingModel.body).toMatchObject({ type: 'error', error: { type: 'invalid_request_error', message: 'model is required' } });
    // Malformed JSON is handled by Fastify's error handler and rendered natively.
    const malformed = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { ...AUTH_A, 'content-type': 'application/json' }, body: '{"model":' });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
  });
});

describe('admin API, SQLite logs/stats, provider health and hot-reloaded config', () => {
  it('protects admin APIs and serves the control-room assets', async () => {
    const noKey = await jsonCall('/admin/api/overview');
    expect(noKey.status).toBe(401);
    expect(noKey.body.error.code).toBe('invalid_admin_key');
    const bearer = await jsonCall('/admin/api/overview', { headers: { Authorization: 'Bearer admin-test-key' } });
    expect(bearer.status).toBe(200);
    expect(bearer.body.catalog).toMatchObject({ source: 'models.dev-v1', stale: false, providerCount: 2 });
    expect(bearer.body.catalog.modelCount).toBeGreaterThan(5);
    const providers = await adminGet('/admin/api/providers');
    expect(providers.providers.map((p: any) => p.id).sort()).toEqual(['anthropic', 'backup-solid', 'my-local-vllm', 'openai', 'primary-flaky', 'resp-up']);
    expect(providers.providers.find((p: any) => p.id === 'my-local-vllm')).toMatchObject({ custom: true, ready: true, credentialConfigured: true, priority: 50, weight: 1, protocol: 'openai' });
    const access = await adminGet('/admin/api/access-info');
    expect(access.clientKeys).toEqual(['gw-test-key', 'gw-second-key']);
    expect(JSON.stringify(access)).not.toContain('admin-test-key');
    expect(JSON.stringify(access)).not.toContain('up-openai-secret');
    const html = await call('/admin');
    expect(html.status).toBe(200);
    expect(await html.text()).toContain('AI 控制室');
    const js = await call('/admin/assets/app.js');
    expect(js.status).toBe(200);
    const jsText = await js.text();
    expect(jsText).toContain('年度用量日历');
    expect(jsText).toContain('请求结果构成');
    expect(jsText).toContain('响应延迟分布');
    expect(jsText).toContain('本地自然日');
    expect(jsText).toContain('周一起算');
    expect(jsText).not.toContain('CONTROL ROOM /');
    const css = await call('/admin/assets/app.css');
    expect(css.status).toBe(200);
    const cssText = await css.text();
    expect(cssText).toContain('.cal-cell[data-level="4"]');
    expect(cssText).toContain('.cal-cell[data-level="5"]');
    expect(cssText).toContain('.period-grid');
    const health = await jsonCall('/healthz');
    expect(health.body.ok).toBe(true);
  });

  it('filters and paginates detailed request logs through the admin API', async () => {
    const all = await adminGet('/admin/api/logs?limit=200');
    expect(all.total).toBeGreaterThan(15);
    expect(all.items.length).toBeLessThanOrEqual(200);
    const first = all.items[0];
    expect(first).toHaveProperty('requestId');
    expect(first).toHaveProperty('attempts');
    expect(first).not.toHaveProperty('messages');
    const filtered = await adminGet('/admin/api/logs?provider=anthropic&status=200&model=claude&limit=10');
    expect(filtered.total).toBeGreaterThan(0);
    for (const item of filtered.items) {
      expect(item.providerId).toBe('anthropic');
      expect(item.statusCode).toBe(200);
      expect(`${item.requestedModel} ${item.resolvedModel}`).toContain('claude');
    }
    const failed = await adminGet('/admin/api/logs?outcome=error&status=429');
    expect(failed.total).toBeGreaterThanOrEqual(1);
    expect(failed.items[0]).toMatchObject({ statusCode: 429, outcome: 'error' });
    const page1 = await adminGet('/admin/api/logs?limit=3&offset=0');
    const page2 = await adminGet('/admin/api/logs?limit=3&offset=3');
    expect(page1.items).toHaveLength(3);
    expect(page2.items).toHaveLength(3);
    expect(page1.items[0].id).not.toBe(page2.items[0].id);
    const invalid = await jsonCall('/admin/api/logs?limit=5000', { headers: ADMIN });
    expect(invalid.status).toBe(400);
    const detail = await adminGet(`/admin/api/logs/${page1.items[0].id}`);
    expect(detail.requestId).toBe(page1.items[0].requestId);
    expect(Array.isArray(detail.attempts)).toBe(true);
    const missing = await jsonCall('/admin/api/logs/999999', { headers: ADMIN });
    expect(missing.status).toBe(404);
    // Stored rows do not contain any submitted prompt marker from our tests.
    const rows = runtime.db.db.prepare('SELECT * FROM requests').all();
    const text = JSON.stringify(rows);
    expect(text).not.toContain('PROMPT_SECRET_MARKER_9f31');
    expect(text).not.toContain('ANTHROPIC_PROMPT_MARKER_77aa');
    expect(text).not.toContain('up-openai-secret');
    expect(text).not.toContain('up-anthropic-secret');
  });

  it('aggregates statistics by hour/day, fills empty buckets, and returns provider breakdown', async () => {
    const now = Date.now();
    const from = now - 36 * 3600000;
    const hour = await adminGet(`/admin/api/stats?bucket=hour&from=${from}&to=${now}&tz_offset=${-new Date().getTimezoneOffset()}`);
    expect(hour.summary.requests).toBeGreaterThan(15);
    expect(hour.summary.inputTokens).toBeGreaterThan(0);
    expect(hour.summary.outputTokens).toBeGreaterThan(0);
    expect(hour.summary.costUsd).toBeGreaterThan(0);
    expect(hour.buckets.length).toBeGreaterThanOrEqual(36);
    expect(hour.buckets.length).toBeLessThanOrEqual(38);
    expect(hour.buckets[0]).toHaveProperty('requests');
    expect(hour.buckets.some((b: any) => b.requests === 0)).toBe(true);
    const sumReq = hour.buckets.reduce((s: number, b: any) => s + b.requests, 0);
    expect(sumReq).toBe(hour.summary.requests);
    const sumTokens = hour.buckets.reduce((s: number, b: any) => s + b.totalTokens, 0);
    expect(sumTokens).toBe(hour.summary.totalTokens);
    const allLogs = await adminGet('/admin/api/logs?limit=1');
    expect(hour.summary.requests).toBe(allLogs.total);
    expect(hour.byProvider.length).toBeGreaterThanOrEqual(4);
    const openaiRow = hour.byProvider.find((r: any) => r.providerId === 'openai');
    expect(openaiRow.requests).toBeGreaterThan(0);
    expect(openaiRow.totalTokens).toBeGreaterThan(0);
    // Cost components come from the same stored request rows and sum to the total estimate.
    expect(hour.summary.inputCostUsd).toBeGreaterThan(0);
    expect(hour.summary.outputCostUsd).toBeGreaterThan(0);
    expect(hour.summary.inputCostUsd + hour.summary.outputCostUsd + hour.summary.cacheReadCostUsd + hour.summary.cacheWriteCostUsd).toBeCloseTo(hour.summary.costUsd, 8);
    // Extra chart dimensions cover every request exactly once.
    expect(hour.byModel.length).toBeGreaterThan(0);
    expect(hour.byModel.reduce((s: number, r: any) => s + r.requests, 0)).toBe(hour.summary.requests);
    expect(hour.byModel.some((r: any) => r.requests > 0 && r.totalTokens > 0 && r.avgLatencyMs !== null)).toBe(true);
    expect(hour.byModel.length).toBeLessThanOrEqual(20);
    expect(hour.byProtocol.length).toBeGreaterThan(0);
    expect(hour.byProtocol.reduce((s: number, r: any) => s + r.requests, 0)).toBe(hour.summary.requests);
    expect(hour.byProtocol.some((r: any) => r.protocol === 'openai-chat' && r.requests > 0)).toBe(true);
    expect(hour.byLatency.map((r: any) => r.id)).toEqual(['lt500', 'ms500_1000', 'ms1000_3000', 'ms3000_10000', 'gte10000']);
    expect(hour.byLatency.reduce((s: number, r: any) => s + r.requests, 0)).toBe(hour.summary.requests);
    expect(hour.byLatency[0].requests).toBeGreaterThan(0);
    expect(hour.byClient.length).toBeGreaterThan(0);
    expect(hour.byClient.reduce((s: number, r: any) => s + r.requests, 0)).toBe(hour.summary.requests);
    expect(hour.byClient.every((r: any) => typeof r.client === 'string' && r.client.length > 0)).toBe(true);
    const day = await adminGet(`/admin/api/stats?bucket=day&from=${now - 30 * 86400000}&to=${now}&tz_offset=480`);
    expect(day.buckets.length).toBe(31);
    expect(day.summary.requests).toBe(hour.summary.requests);
    expect(day.byProvider.every((r: any) => typeof r.costUsd === 'number')).toBe(true);
    const filtered = await adminGet(`/admin/api/stats?bucket=day&from=${now - 30 * 86400000}&to=${now}&tz_offset=480&provider=anthropic`);
    expect(filtered.summary.requests).toBeGreaterThan(0);
    expect(filtered.byProvider).toHaveLength(1);
    expect(filtered.byProvider[0].providerId).toBe('anthropic');
    expect(filtered.summary.requests).toBeLessThan(day.summary.requests);
    expect(filtered.byModel.reduce((s: number, r: any) => s + r.requests, 0)).toBe(filtered.summary.requests);
    expect(filtered.byProtocol.reduce((s: number, r: any) => s + r.requests, 0)).toBe(filtered.summary.requests);
    expect(filtered.byLatency.reduce((s: number, r: any) => s + r.requests, 0)).toBe(filtered.summary.requests);
    expect(filtered.byClient.reduce((s: number, r: any) => s + r.requests, 0)).toBe(filtered.summary.requests);
    const bad = await jsonCall('/admin/api/stats?bucket=minute', { headers: ADMIN });
    expect(bad.status).toBe(400);
    const calendar = await adminGet(`/admin/api/calendar?from=${now - 364 * 86400000}&to=${now}&tz_offset=480`);
    expect(calendar.days.length).toBe(365);
    expect(calendar.days[0].bucket).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(calendar.days.reduce((s: number, d: any) => s + d.requests, 0)).toBe(hour.summary.requests);
    expect(calendar.max.tokens).toBeGreaterThan(0);
    // Invalid timezone and inverted ranges are rejected rather than silently mis-bucketed.
    expect((await jsonCall('/admin/api/calendar?tz_offset=999', { headers: ADMIN })).status).toBe(400);
    expect((await jsonCall(`/admin/api/stats?bucket=day&from=${now}&to=${now - 1000}`, { headers: ADMIN })).status).toBe(400);
  });

  it('reports quota cards for every configured provider and local usage even when quota is unsupported', async () => {
    const data = await adminGet('/admin/api/quota');
    expect(data.cards).toHaveLength(6);
    expect(data.ttlSeconds).toBe(120);
    const byId = Object.fromEntries(data.cards.map((c: any) => [c.providerId, c]));
    expect(byId.anthropic.status).toBe('unsupported');
    expect(byId.anthropic.error).toContain('API Key');
    expect(byId.openai.status).toBe('unsupported');
    expect(byId['my-local-vllm'].status).toBe('unsupported');
    expect(byId.openai.local.requests).toBeGreaterThan(0);
    expect(byId.openai.local.tokens).toBeGreaterThan(0);
    expect(byId.openai).not.toHaveProperty('data');
    const post = await jsonCall('/admin/api/quota/refresh', { headers: ADMIN, method: 'POST' });
    expect(post.status).toBe(200);
    expect(post.body.cards).toHaveLength(6);
  });

  it('lists every exposed model with source providers ordered by priority for conflict inspection', async () => {
    const directory = await adminGet('/admin/api/models');
    expect(directory.total).toBe(directory.models.length);
    const collision = directory.models.find((m: any) => m.id === 'resilient-model');
    expect(collision).toMatchObject({ conflict: true, isAlias: false, isProviderQualified: false });
    expect(collision.sources.map((s: any) => [s.providerId, s.priority])).toEqual([['primary-flaky', 100], ['backup-solid', 40]]);
    expect(collision.sources[0]).toMatchObject({ providerName: 'primary-flaky', modelId: 'resilient-model', ready: true });
    expect(directory.conflictCount).toBeGreaterThanOrEqual(1);
    const pinned = directory.models.find((m: any) => m.id === 'backup-solid/resilient-model');
    expect(pinned).toMatchObject({ isProviderQualified: true, conflict: false, sources: [{ providerId: 'backup-solid', priority: 40 }] });
    const alias = directory.models.find((m: any) => m.id === 'fast-local');
    expect(alias).toMatchObject({ isAlias: true, aliasTarget: 'my-local-vllm/qwen-local', sources: [{ providerId: 'my-local-vllm', modelId: 'qwen-local' }] });
    expect(directory.models.some((m: any) => m.id === 'gpt-mock' && m.sources[0].providerId === 'openai')).toBe(true);
    expect((await jsonCall('/admin/api/models')).status).toBe(401);
  });

  it('tests upstream connectivity and returns the live model list without saving config or logging inference', async () => {
    const logsBefore = runtime.db.listLogs({ limit: 1, offset: 0 }).total;
    const known = await jsonCall('/admin/api/provider-probe', { headers: ADMIN, method: 'POST', body: { mode: 'known', providerId: 'openai', apiKey: 'up-openai-secret' } });
    expect(known.status).toBe(200);
    expect(known.body).toMatchObject({ ok: true, count: 5 });
    expect(known.body.models.map((m: any) => m.id)).toContain('gpt-mock');
    expect(known.body.models.map((m: any) => m.id)).toContain('local-live-model');
    expect(known.body.models.find((m: any) => m.id === 'gpt-mock').known).toBe(true);
    expect(known.body.models.find((m: any) => m.id === 'local-live-model').known).toBe(false);
    expect(JSON.stringify(known.body)).not.toContain('up-openai-secret');
    expect(world.calls.at(-1)).toMatchObject({ method: 'GET', url: '/v1/models' });
    const wrong = await jsonCall('/admin/api/provider-probe', { headers: ADMIN, method: 'POST', body: { mode: 'known', providerId: 'openai', apiKey: 'wrong-key' } });
    expect(wrong.status).toBe(200);
    expect(wrong.body.ok).toBe(false);
    expect(wrong.body.error).toContain('401');
    const custom = await jsonCall('/admin/api/provider-probe', { headers: ADMIN, method: 'POST', body: { mode: 'custom', baseUrl: `${world.baseUrl}/v1`, protocol: 'openai', apiKey: 'local-key' } });
    expect(custom.body).toMatchObject({ ok: true, count: 5 });
    const auth = await jsonCall('/admin/api/provider-probe', { method: 'POST', body: { mode: 'known', providerId: 'openai', apiKey: 'up-openai-secret' } });
    expect(auth.status).toBe(401);
    expect(runtime.db.listLogs({ limit: 1, offset: 0 }).total).toBe(logsBefore);
    expect((await adminGet('/admin/api/config')).yaml.includes('local-live-model')).toBe(false);
  });

  it('redacts secrets in the config editor, preserves them on save, and hot-reloads provider add/remove/invalid edits', async () => {
    const initial = await adminGet('/admin/api/config');
    expect(initial.redacted).toBe(true);
    expect(initial.yaml).not.toContain('up-openai-secret');
    expect(initial.yaml).not.toContain('admin-test-key');
    expect(initial.yaml).not.toContain('gw-test-key');
    expect(initial.yaml).toContain('claude-mock');
    expect(initial.yaml).toContain('__GATEWAY_SECRET_PRESERVED__');
    const initialVersion = initial.version;
    // Saving the redacted text unchanged must restore all real secrets without bumping routes away.
    const same = await jsonCall('/admin/api/config', { headers: ADMIN, method: 'PUT', body: { yaml: initial.yaml } });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ ok: true, changed: true });
    expect(same.body.version).toBe(initialVersion + 1);
    const diskAfterSame = await fs.readFile(configPath, 'utf8');
    expect(diskAfterSame).toContain('up-openai-secret');
    expect(diskAfterSame).toContain('up-anthropic-secret');
    expect(diskAfterSame).not.toContain('__GATEWAY_SECRET_PRESERVED__');
    // Add a new provider through the editor. The server is not restarted.
    const addition = [
      '  - id: hot-added',
      '    custom: true',
      `    base_url: "${world.baseUrl}/v1"`,
      '    protocol: openai',
      '    api_key: "local-key"',
      '    priority: 20',
      '    models:',
      '      - name: hot-model',
      '        cost: { input: 0.5, output: 1.5 }',
      '',
    ].join('\n');
    const redactedNow = (await adminGet('/admin/api/config')).yaml;
    expect(redactedNow).toContain('providers:');
    const addedYaml = redactedNow.replace(/\nmodel_aliases:/, `\n${addition}model_aliases:`);
    expect(addedYaml).toContain('hot-added');
    const added = await jsonCall('/admin/api/config', { headers: ADMIN, method: 'PUT', body: { yaml: addedYaml } });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const modelsJson = await jsonCall('/v1/models', { headers: AUTH_O });
    expect(modelsJson.body.data.map((m: any) => m.id)).toContain('hot-model');
    const hotCall = await call('/p/hot-added/v1/chat/completions', { headers: AUTH_O, body: { model: 'hot-model', messages: [{ role: 'user', content: 'hot reload works' }] } });
    expect(hotCall.status).toBe(200);
    const hotLog = await logFor(hotCall);
    expect(hotLog).toMatchObject({ providerId: 'hot-added', resolvedModel: 'hot-model', surface: 'provider' });
    expect(hotLog.costUsd).toBeCloseTo(90 * 0.5 / 1e6 + 10 * 0.5 / 1e6 + 20 * 1.5 / 1e6, 9);
    expect((await adminGet('/admin/api/overview')).config.version).toBeGreaterThan(initialVersion + 1);
    const providersAfterAdd = await adminGet('/admin/api/providers');
    expect(providersAfterAdd.providers.some((p: any) => p.id === 'hot-added' && p.ready)).toBe(true);
    // Invalid YAML is rejected and the previous good config (including hot-added) stays active.
    const invalid = await jsonCall('/admin/api/config', { headers: ADMIN, method: 'PUT', body: { yaml: 'providers: [' } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.ok).toBe(false);
    expect((await jsonCall('/p/hot-added/v1/chat/completions', { headers: AUTH_O, body: { model: 'hot-model', messages: [{ role: 'user', content: 'still alive' }] } })).status).toBe(200);
    // A semantically invalid edit is also rejected and keeps the active config.
    const semantic = await jsonCall('/admin/api/config', { headers: ADMIN, method: 'PUT', body: { yaml: addedYaml.replace(/request_timeout_ms:.*\n/, 'request_timeout_ms: -1\n') } });
    expect(semantic.status).toBe(400);
    expect(semantic.body.error).toContain('request_timeout_ms');
    // External file edit with invalid content: reload returns ok:false and keeps the last good config.
    await fs.writeFile(configPath, 'gateway: [not valid', 'utf8');
    const badReload = await jsonCall('/admin/api/config/reload', { headers: ADMIN, method: 'POST' });
    expect(badReload.status).toBe(200);
    expect(badReload.body.ok).toBe(false);
    expect((await jsonCall('/p/hot-added/v1/chat/completions', { headers: AUTH_O, body: { model: 'hot-model', messages: [{ role: 'user', content: 'survives bad disk edit' }] } })).status).toBe(200);
    // Restoring the original redacted config hot-removes the provider and its model.
    const restore = await jsonCall('/admin/api/config', { headers: ADMIN, method: 'PUT', body: { yaml: initial.yaml } });
    expect(restore.status, JSON.stringify(restore.body)).toBe(200);
    const modelsAfterRemove = await jsonCall('/v1/models', { headers: AUTH_O });
    expect(modelsAfterRemove.body.data.map((m: any) => m.id)).not.toContain('hot-model');
    const removedCall = await jsonCall('/p/hot-added/v1/chat/completions', { headers: AUTH_O, body: { model: 'hot-model', messages: [{ role: 'user', content: 'gone' }] } });
    expect(removedCall.status).toBe(404);
    // Secrets were restored again and are still redacted from the admin view.
    const finalView = await adminGet('/admin/api/config');
    expect(finalView.yaml).not.toContain('up-openai-secret');
    expect((await fs.readFile(configPath, 'utf8'))).toContain('up-openai-secret');
    const afterRestore = await jsonCall('/v1/chat/completions', { headers: AUTH_O, body: { model: 'gpt-mock', messages: [{ role: 'user', content: 'still routes' }] } });
    expect(afterRestore.status).toBe(200);
  });

  it('supports manual catalog refresh and retains the last good snapshot if refresh fails', async () => {
    const before = await adminGet('/admin/api/catalog');
    expect(before.status.providerCount).toBe(2);
    const refreshed = await jsonCall('/admin/api/catalog/refresh', { headers: ADMIN, method: 'POST' });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refreshed).toBe(true);
    expect(refreshed.body.status.fetchedAtMs).toBeGreaterThanOrEqual(before.status.fetchedAtMs);
    // Test failure behavior at the CatalogManager layer with an injected failing fetch.
    const { CatalogManager } = await import('../src/catalog/modelsdev.js');
    const cacheDir = await makeTempDir('ai-gateway-catalog-');
    try {
      const good = new CatalogManager(cacheDir, { useV2: false, includeProviders: [], ttlMs: 1000, ttlHours: 0.001, url: `${world.baseUrl}/api.json` }, globalThis.fetch, 15);
      await good.init();
      expect(good.getSnapshot().stale).toBe(false);
      expect(Object.keys(good.getSnapshot().providers)).toEqual(['openai', 'anthropic']);
      good.stop();
      const failing = new CatalogManager(cacheDir, { useV2: false, includeProviders: [], ttlMs: 1000, ttlHours: 0.001, url: `${world.baseUrl}/broken-api.json` }, globalThis.fetch, 15);
      await failing.loadCache();
      expect(failing.getSnapshot().providers.openai).toBeTruthy();
      await failing.refresh(true);
      const snap = failing.getSnapshot();
      expect(snap.stale).toBe(true);
      expect(snap.lastError).toContain('404');
      expect(Object.keys(snap.providers)).toEqual(['openai', 'anthropic']);
      expect(failing.status()).toMatchObject({ stale: true, lastError: expect.stringContaining('404'), providerCount: 2 });
      failing.stop();
    } finally {
      await fs.rm(cacheDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('saves structured config documents for the visual provider manager, preserves existing secrets, and rejects stale versions', async () => {
    const original = await adminGet('/admin/api/config-document');
    expect(original.redacted).toBe(true);
    expect(original.document.providers).toHaveLength(6);
    expect(JSON.stringify(original.document)).not.toContain('up-openai-secret');
    expect(JSON.stringify(original.document)).not.toContain('admin-test-key');
    expect(JSON.stringify(original.document)).toContain('__GATEWAY_SECRET_PRESERVED__');
    const next = structuredClone(original.document);
    next.providers.push({
      id: 'visual-added',
      name: 'Visual Added',
      custom: true,
      base_url: `${world.baseUrl}/v1`,
      protocol: 'openai',
      api_key: 'local-key',
      priority: 15,
      weight: 0.5,
      models: [{ name: 'visual-model', reasoning: true, tool_call: true, cost: { input: 1, output: 2 } }],
    });
    const saved = await jsonCall('/admin/api/config-document', { headers: ADMIN, method: 'PUT', body: { document: next, expectedVersion: original.version } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({ ok: true, changed: true, version: original.version + 1 });
    const listed = await jsonCall('/v1/models', { headers: AUTH_O });
    expect(listed.body.data.map((m: any) => m.id)).toContain('visual-model');
    const addedCall = await call('/p/visual-added/v1/chat/completions', { headers: AUTH_O, body: { model: 'visual-model', messages: [{ role: 'user', content: 'structured editor' }] } });
    expect(addedCall.status).toBe(200);
    const addedLog = await logFor(addedCall);
    expect(addedLog).toMatchObject({ providerId: 'visual-added', resolvedModel: 'visual-model', surface: 'provider', pricingStatus: 'estimated' });
    // Unchanged secret sentinels in the document restored every real key on disk.
    const disk = await fs.readFile(configPath, 'utf8');
    expect(disk).toContain('up-openai-secret');
    expect(disk).toContain('up-anthropic-secret');
    expect(disk).not.toContain('__GATEWAY_SECRET_PRESERVED__');
    // Stale visual-editor submissions are rejected with 409 instead of clobbering newer edits.
    const stale = await jsonCall('/admin/api/config-document', { headers: ADMIN, method: 'PUT', body: { document: original.document, expectedVersion: original.version } });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain('请重新加载');
    // Removing the provider through the same structured API is immediately reflected in routes.
    const current = await adminGet('/admin/api/config-document');
    const without = structuredClone(current.document);
    without.providers = without.providers.filter((p: any) => p.id !== 'visual-added');
    const removed = await jsonCall('/admin/api/config-document', { headers: ADMIN, method: 'PUT', body: { document: without, expectedVersion: current.version } });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect((await jsonCall('/v1/models', { headers: AUTH_O })).body.data.map((m: any) => m.id)).not.toContain('visual-model');
    expect((await jsonCall('/p/visual-added/v1/chat/completions', { headers: AUTH_O, body: { model: 'visual-model', messages: [] } })).status).toBe(404);
    expect(await fs.readFile(configPath, 'utf8')).toContain('up-openai-secret');
  });
});
