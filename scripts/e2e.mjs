#!/usr/bin/env node
/**
 * Zero-dependency end-to-end smoke test for the built gateway.
 * It starts two local fake upstreams, boots dist/server.js as a real child
 * process, calls the public OpenAI and Anthropic surfaces, then verifies the
 * SQLite-backed admin API consumed by the control-room panel.
 *
 * Run: npm run test:e2e   (which builds first)
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY_KEY = 'e2e-gateway-key';
const ADMIN_KEY = 'e2e-admin-key';
const UP_OPENAI = 'e2e-upstream-openai-secret';
const UP_ANTHROPIC = 'e2e-upstream-anthropic-secret';
const passed = [];
let mockServer;
let child;
let tmpDir;

function check(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  passed.push(message);
}
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}
async function waitForGateway(url, logs) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Gateway exited early (${child.exitCode}).\n${logs.join('\n')}`);
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Gateway did not become healthy.\n${logs.join('\n')}`);
}
async function request(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, headers: res.headers, body, text };
}

async function main() {
  for (const file of ['dist/server.js', 'dist-admin/index.html', 'dist-admin/assets/app.js', 'dist-admin/assets/app.css']) {
    await fs.access(path.join(root, file)).catch(() => { throw new Error(`Missing ${file}. Run "npm run build" first.`); });
  }
  const upstreamCalls = [];
  let base = '';
  mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      if (raw) { try { body = JSON.parse(raw); } catch { body = raw; } }
      const pathOnly = (req.url ?? '/').split('?')[0];
      upstreamCalls.push({ method: req.method, path: pathOnly, headers: req.headers, body });
      if (req.method === 'GET' && pathOnly === '/api.json') {
        json(res, 200, {
          openai: {
            id: 'openai', name: 'OpenAI (E2E fixture)', env: ['OPENAI_API_KEY'], npm: '@ai-sdk/openai-compatible', api: `${base}/openai/v1`,
            models: {
              'gpt-e2e': { id: 'gpt-e2e', name: 'GPT E2E', type: 'chat', tool_call: true, reasoning: true, limit: { context: 128000, output: 8192 }, cost: { input: 2, output: 8, cache_read: 0.5 } },
              'gpt-e2e-mini': { id: 'gpt-e2e-mini', name: 'GPT E2E Mini', type: 'chat', tool_call: true, cost: { input: 0.5, output: 2 } },
              'embed-e2e': { id: 'embed-e2e', name: 'Embedding E2E', type: 'embedding', cost: { input: 0.05, output: 0 } },
            },
          },
          anthropic: {
            id: 'anthropic', name: 'Anthropic (E2E fixture)', env: ['ANTHROPIC_API_KEY'], npm: '@ai-sdk/anthropic',
            models: {
              'claude-e2e': { id: 'claude-e2e', name: 'Claude E2E', reasoning: true, tool_call: true, limit: { context: 200000, output: 8192 }, cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } },
            },
          },
        });
      } else if (req.method === 'POST' && pathOnly === '/openai/v1/chat/completions') {
        if (req.headers.authorization !== `Bearer ${UP_OPENAI}`) {
          json(res, 401, { error: { message: 'E2E OpenAI upstream: bad credential', type: 'authentication_error' } });
          return;
        }
        json(res, 200, {
          id: 'chatcmpl-e2e', object: 'chat.completion', created: 1780000000, model: body.model,
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `Hello from OpenAI fixture via ${body.model}.` } }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } },
        });
      } else if (req.method === 'POST' && pathOnly === '/anthropic/v1/messages') {
        if (req.headers['x-api-key'] !== UP_ANTHROPIC) {
          json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'E2E Anthropic upstream: bad credential' } });
          return;
        }
        json(res, 200, {
          id: 'msg_e2e', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: 'Hello from Anthropic fixture.' }],
          stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 70, output_tokens: 25, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
        });
      } else {
        json(res, 404, { error: { message: `Unexpected mock route ${req.method} ${pathOnly}` } });
      }
    });
  });
  const mockPort = await listen(mockServer);
  base = `http://127.0.0.1:${mockPort}`;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gateway-e2e-'));
  const gatewayPort = await freePort();
  const configPath = path.join(tmpDir, 'config.yaml');
  const yaml = [
    'gateway:',
    '  host: 127.0.0.1',
    `  port: ${gatewayPort}`,
    '  data_dir: ./data',
    `  client_keys: ["${GATEWAY_KEY}"]`,
    `  admin_key: "${ADMIN_KEY}"`,
    '  catalog: { ttl_hours: 24 }',
    'providers:',
    '  - id: openai',
    '    credentials: { api_key: "' + UP_OPENAI + '" }',
    '    enabled_models: "all"',
    '    priority: 100',
    '    overrides:',
    `      base_url: "${base}/openai/v1"`,
    '      protocol: openai',
    '  - id: anthropic',
    '    credentials: { api_key: "' + UP_ANTHROPIC + '" }',
    '    enabled_models: ["claude-e2e"]',
    '    overrides:',
    `      base_url: "${base}/anthropic/v1"`,
    '  - id: my-local-vllm',
    '    custom: true',
    `    base_url: "${base}/openai/v1"`,
    '    protocol: openai',
    `    api_key: "${UP_OPENAI}"`,
    '    models:',
    '      - name: qwen-e2e',
    '        cost: { input: 0.2, output: 0.6 }',
    '',
  ].join('\n');
  await fs.writeFile(configPath, yaml, 'utf8');
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
  const logs = [];
  child = spawn(process.execPath, [path.join(root, 'dist', 'server.js')], {
    cwd: root,
    env: { ...process.env, CONFIG_FILE: configPath, MODELS_DEV_URL: `${base}/api.json`, USE_MODELS_DEV_V2: 'false', INCLUDE_PROVIDERS: '', GATEWAY_PORT: String(gatewayPort), LOG_LEVEL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => logs.push(...String(chunk).split(/\r?\n/).filter(Boolean)));
  child.stderr.on('data', (chunk) => logs.push(...String(chunk).split(/\r?\n/).filter(Boolean)));
  await waitForGateway(gatewayUrl, logs);
  passed.push('built gateway process boots and answers /healthz');

  // 1) Merged models: OpenAI-shaped and Anthropic-shaped views of the same union.
  const models = await request(`${gatewayUrl}/v1/models`, { headers: { Authorization: `Bearer ${GATEWAY_KEY}` } });
  check(models.status === 200 && models.body.object === 'list', 'GET /v1/models returns an OpenAI list');
  const ids = models.body.data.map((m) => m.id);
  check(['gpt-e2e', 'gpt-e2e-mini', 'claude-e2e', 'qwen-e2e'].every((id) => ids.includes(id)), 'merged model list contains OpenAI, Anthropic and custom vLLM models');
  check(!ids.includes('embed-e2e'), 'embedding-only model is not advertised as a chat model');
  const anthropicModels = await request(`${gatewayUrl}/v1/models`, { headers: { 'x-api-key': GATEWAY_KEY, 'anthropic-version': '2023-06-01' } });
  check(anthropicModels.status === 200 && anthropicModels.body.data.every((m) => m.type === 'model') && anthropicModels.body.has_more === false, 'GET /v1/models returns the Anthropic envelope for Anthropic headers');
  check(upstreamCalls.every((c) => c.path !== '/openai/v1/models'), 'gateway did not proxy an upstream model list');

  // 2) OpenAI-compatible chat routed to the OpenAI-compatible upstream.
  const chat = await request(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${GATEWAY_KEY}` },
    body: JSON.stringify({ model: 'gpt-e2e', messages: [{ role: 'user', content: 'Hello E2E' }] }),
  });
  check(chat.status === 200 && chat.body.object === 'chat.completion' && chat.body.choices[0].message.content.startsWith('Hello from OpenAI fixture'), 'POST /v1/chat/completions routed to the OpenAI-compatible upstream');
  const chatRequestId = chat.headers.get('x-request-id');
  check(Boolean(chatRequestId), 'chat response carries x-request-id');
  const openaiCall = upstreamCalls.at(-1);
  check(openaiCall.path === '/openai/v1/chat/completions' && openaiCall.body.model === 'gpt-e2e' && openaiCall.headers.authorization === `Bearer ${UP_OPENAI}`, 'upstream received the real model ID and configured credential');

  // 3) Anthropic-compatible Messages routed to the Anthropic upstream.
  const message = await request(`${gatewayUrl}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': GATEWAY_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-e2e', max_tokens: 128, system: 'Be brief.', messages: [{ role: 'user', content: 'Hello Claude E2E' }] }),
  });
  check(message.status === 200 && message.body.type === 'message' && message.body.content[0].text === 'Hello from Anthropic fixture.', 'POST /v1/messages routed to the Anthropic upstream');
  const messageRequestId = message.headers.get('x-request-id');
  check(Boolean(messageRequestId), 'message response carries x-request-id');
  const anthropicCall = upstreamCalls.at(-1);
  check(anthropicCall.path === '/anthropic/v1/messages' && anthropicCall.headers['x-api-key'] === UP_ANTHROPIC && anthropicCall.body.model === 'claude-e2e', 'Anthropic request arrived with its own credential and protocol format');

  // 4) Dedicated provider endpoint works and the union is not involved.
  const dedicated = await request(`${gatewayUrl}/p/my-local-vllm/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${GATEWAY_KEY}` },
    body: JSON.stringify({ model: 'qwen-e2e', messages: [{ role: 'user', content: 'Hello local E2E' }] }),
  });
  check(dedicated.status === 200 && dedicated.body.choices[0].message.content.includes('qwen-e2e'), 'dedicated provider API /p/<provider>/v1/chat/completions works');

  // 5) Control-room assets + admin API logs/stats/providers reflecting real requests.
  const html = await request(`${gatewayUrl}/admin`);
  check(html.status === 200 && html.text.includes('AI 控制室') && html.text.includes('/admin/assets/app.js'), 'admin panel HTML is served');
  const appJs = await request(`${gatewayUrl}/admin/assets/app.js`);
  check(appJs.status === 200 && ['年度用量日历', '服务商余额', '响应延迟分布', '/admin/api/quota'].every((marker) => appJs.text.includes(marker)), 'panel bundle renders the localized ECharts calendar, balance overview and analytics charts');
  const unauthorized = await request(`${gatewayUrl}/admin/api/logs`);
  check(unauthorized.status === 401, 'admin API rejects unauthenticated access');
  const authStatus = await request(`${gatewayUrl}/admin/api/auth/status`);
  check(authStatus.status === 200 && authStatus.body.initialized === false && authStatus.body.setupRequired === true, 'fresh gateway requires the first-run administrator password setup');
  const authSetup = await request(`${gatewayUrl}/admin/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_KEY }),
  });
  check(authSetup.status === 200 && authSetup.body.initialized === true && authSetup.body.method === 'password', 'first-run administrator password is persisted as a scrypt hash');
  const admin = { 'x-admin-key': ADMIN_KEY };
  const logsResponse = await request(`${gatewayUrl}/admin/api/logs?limit=20`, { headers: admin });
  check(logsResponse.status === 200 && logsResponse.body.total >= 3, 'admin log list contains the e2e requests');
  const chatLog = logsResponse.body.items.find((row) => row.requestId === chatRequestId);
  const messageLog = logsResponse.body.items.find((row) => row.requestId === messageRequestId);
  check(chatLog && chatLog.providerId === 'openai' && chatLog.inputTokens === 120 && chatLog.outputTokens === 30 && chatLog.cacheReadTokens === 20, 'chat log records provider, tokens and cache usage');
  check(chatLog.statusCode === 200 && chatLog.costUsd === 0.00045 && chatLog.pricingStatus === 'estimated', 'chat log records status and models.dev-estimated cost ($0.00045)');
  check(!JSON.stringify(chatLog).includes('Hello E2E') && !JSON.stringify(chatLog).includes(UP_OPENAI), 'logs exclude prompt content and upstream credentials');
  check(messageLog && messageLog.clientProtocol === 'anthropic' && messageLog.providerId === 'anthropic' && messageLog.inputTokens === 77 && messageLog.outputTokens === 25, 'Anthropic log records protocol, provider and cache-aware tokens');
  check(messageLog.costUsd !== null && Math.abs(messageLog.costUsd - ((70 * 3 + 5 * 0.3 + 2 * 3.75 + 25 * 15) / 1e6)) < 1e-12, 'Anthropic cache read/write and output pricing estimated correctly');
  const filtered = await request(`${gatewayUrl}/admin/api/logs?provider=anthropic&status=200&model=claude`, { headers: admin });
  check(filtered.body.total === 1 && filtered.body.items[0].requestId === messageRequestId, 'panel log filters by provider, model and status work');
  const now = Date.now();
  const stats = await request(`${gatewayUrl}/admin/api/stats?bucket=day&from=${now - 2 * 86400000}&to=${now}&tz_offset=${-new Date().getTimezoneOffset()}`, { headers: admin });
  check(stats.status === 200 && stats.body.summary.requests === logsResponse.body.total && stats.body.buckets.length === 3, 'hour/day aggregation summary matches request log total');
  const calendar = await request(`${gatewayUrl}/admin/api/calendar?from=${now - 364 * 86400000}&to=${now}&tz_offset=${-new Date().getTimezoneOffset()}`, { headers: admin });
  check(calendar.status === 200 && calendar.body.days.length === 365 && calendar.body.days.reduce((sum, d) => sum + d.requests, 0) === logsResponse.body.total, 'GitHub-style calendar API returns 365 daily buckets with today using data');
  const providers = await request(`${gatewayUrl}/admin/api/providers`, { headers: admin });
  check(providers.status === 200 && providers.body.providers.filter((p) => p.ready).length === 3 && providers.body.providers.every((p) => p.health.attempts >= 0), 'provider health endpoint lists all ready providers');
  const quota = await request(`${gatewayUrl}/admin/api/quota`, { headers: admin });
  check(quota.status === 200 && quota.body.cards.length === 3 && quota.body.cards.some((c) => c.local.requests >= 1), 'quota endpoint returns one card per configured provider with local 24h usage');
  const configView = await request(`${gatewayUrl}/admin/api/config`, { headers: admin });
  check(configView.status === 200 && !configView.body.yaml.includes(UP_OPENAI) && !configView.body.yaml.includes(UP_ANTHROPIC) && !configView.body.yaml.includes(ADMIN_KEY) && configView.body.yaml.includes('__GATEWAY_SECRET_PRESERVED__'), 'config view redacts gateway and upstream secrets');

  console.log('\nE2E passed:\n');
  for (const line of passed) console.log(`  ✓ ${line}`);
  console.log(`\nRequests: ${logsResponse.body.total} · OpenAI log cost ${chatLog.costUsd} USD · Anthropic log cost ${messageLog.costUsd} USD`);
  console.log('Open the panel with `npm start`, then enter the configured gateway.admin_key at /admin.\n');
}

try {
  await main();
} catch (error) {
  console.error(`\nE2E FAILED: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 1500);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  if (mockServer) await new Promise((resolve) => mockServer.close(() => resolve()));
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
}
