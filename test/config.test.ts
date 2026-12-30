import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { ConfigManager, ConfigValidationError, parseConfigText, redactedConfigYaml, restoreRedactedSecrets, SECRET_SENTINEL } from '../src/config/config.js';
import { buildCatalogUrl, normalizeModelsDev } from '../src/catalog/modelsdev.js';
import { buildUpstreamAuth, CredentialError, ensureFreshCredential, type RuntimeCredentials } from '../src/providers/auth.js';
import type { CatalogSnapshot } from '../src/types.js';
import { buildRouter } from '../src/providers/router.js';

const baseGateway = {
  gateway: { client_keys: ['client-key'], admin_key: 'admin-key', data_dir: './data' },
  providers: [],
};
function configText(extra: Record<string, unknown> = {}, env = {}): string {
  return YAML.stringify({ ...baseGateway, ...extra });
}

describe('YAML configuration, environment interpolation and secret redaction', () => {
  it('ships a minimal config.example.yaml with no forced providers or secrets, reading the client key from env', async () => {
    const text = await fs.readFile(path.resolve('config.example.yaml'), 'utf8');
    const env = { GATEWAY_CLIENT_KEY: 'example-client-key', GATEWAY_CLIENT_KEY_2: '' };
    const parsed = parseConfigText(text, { sourcePath: path.resolve('config.example.yaml'), env });
    expect(parsed.settings.clientKeys).toEqual(['example-client-key']);
    expect(parsed.providers).toEqual([]);
    expect(parsed.modelAliases).toEqual({});
    expect(parsed.settings.dataDir).toBe(path.resolve('data'));
    expect(parsed.raw).not.toHaveProperty('gateway.admin_key');
    expect(text.length).toBeLessThan(2000);
  });

  it('interpolates env references recursively with defaults and marks empty upstream credentials as missing', () => {
    const text = configText({
      gateway: { client_keys: ['${CLIENT_A:-fallback}', '${CLIENT_B}'], admin_key: '${ADMIN_KEY}', data_dir: './${DATA_FOLDER:-storage}' },
      providers: [
        { id: 'openai', credentials: { api_key: '${MISSING_UPSTREAM_KEY}' }, enabled_models: 'all' },
        { id: 'my-custom', custom: true, base_url: 'http://localhost:9000/v1', protocol: 'openai', auth: 'none', models: ['m1', { name: 'm2', cost: { input: 0.1, output: 0.2 } }], headers: { 'X-Org': '${ORG_NAME:-personal}' }, quota: { adapter: 'generic', endpoint: 'https://quota.example/${TENANT}', headers: { Authorization: 'Bearer ${QUOTA_TOKEN}' } } },
      ],
      model_aliases: { fast: { provider: 'my-custom', model: 'm2' } },
    });
    const parsed = parseConfigText(text, { sourcePath: path.resolve('tmp/config.yaml'), env: { CLIENT_B: 'secret-b', ADMIN_KEY: 'admin-secret', DATA_FOLDER: 'store', ORG_NAME: 'acme', TENANT: 'team-7', QUOTA_TOKEN: 'q-secret' } });
    expect(parsed.settings.clientKeys).toEqual(['fallback', 'secret-b']);
    expect(path.basename(parsed.settings.dataDir)).toBe('store');
    expect(parsed.providers[0]!.credentials?.api_key).toBe('');
    expect(parsed.providers[1]).toMatchObject({ overrides: { headers: { 'X-Org': 'acme' }, quota: { endpoint: 'https://quota.example/team-7', headers: { Authorization: 'Bearer q-secret' } }, auth: 'none' } });
    expect(parsed.modelAliases).toEqual({ fast: ['my-custom/m2'] });
    // Provider-scoped aliases are merged into the global alias table.
    const scoped = parseConfigText(configText({ providers: [{ id: 'p', custom: true, base_url: 'http://x/v1', protocol: 'openai', api_key: 'k', models: ['m'], model_aliases: { quick: 'm' } }] }), { env: {} });
    expect(scoped.modelAliases).toEqual({ quick: ['p/m'] });
  });

  it('parses many-to-one alias groups with strings, provider/model targets and {provider, model} objects while keeping legacy single aliases', () => {
    const text = configText({
      model_aliases: {
        DeepSeek: ['deepseek/deepseek-chat', 'openrouter/deepseek-chat', { provider: 'local', model: 'deepseek-r1' }, 'deepseek/deepseek-chat'],
        legacy: 'openai/gpt-alt',
      },
    });
    const parsed = parseConfigText(text, { env: {} });
    expect(parsed.modelAliases).toEqual({
      DeepSeek: ['deepseek/deepseek-chat', 'openrouter/deepseek-chat', 'local/deepseek-r1'],
      legacy: ['openai/gpt-alt'],
    });
    const invalid = configText({ model_aliases: { empty: [], bad: [123, { provider: 'p' }] } });
    let caught: ConfigValidationError | null = null;
    try { parseConfigText(invalid, { env: {} }); } catch (error) { caught = error as ConfigValidationError; }
    expect(caught).toBeInstanceOf(ConfigValidationError);
    const joined = caught!.issues.join('\n');
    expect(joined).toContain('model_aliases.empty must contain at least one target');
    expect(joined).toContain('model_aliases.bad[0]');
    expect(joined).toContain('model_aliases.bad[1]');
  });

  it('prefers USE_MODELS_DEV_V2 / INCLUDE_PROVIDERS environment switches over YAML catalog settings', () => {
    const yaml = configText({ gateway: { ...baseGateway.gateway, catalog: { use_v2: false, include_providers: ['ignored'], ttl_hours: 6 } } });
    const fallback = parseConfigText(yaml, { env: {} });
    expect(fallback.settings.catalog).toMatchObject({ useV2: false, includeProviders: ['ignored'], ttlHours: 6 });
    const env = { USE_MODELS_DEV_V2: 'true', INCLUDE_PROVIDERS: 'openai-codex, openai-chatgpt,google-ai-plan', MODELS_DEV_TTL_HOURS: '12' };
    const parsed = parseConfigText(yaml, { env });
    expect(parsed.settings.catalog).toMatchObject({ useV2: true, includeProviders: ['openai-codex', 'openai-chatgpt', 'google-ai-plan'], ttlHours: 12 });
    // Deployment environment wins over YAML listener/data-dir values (used by the Docker image).
    const container = parseConfigText(yaml, { env: { GATEWAY_HOST: '0.0.0.0', GATEWAY_PORT: '9090', GATEWAY_DATA_DIR: '/data' } });
    expect(container.settings).toMatchObject({ host: '0.0.0.0', port: 9090, dataDir: '/data' });
    const url = buildCatalogUrl(parsed.settings.catalog);
    expect(url.startsWith('https://models.dev/experimental/v2.0/api.json')).toBe(true);
    const params = new URL(url).searchParams;
    expect(params.get('include')).toBe('openai-codex,openai-chatgpt,google-ai-plan');
    expect(buildCatalogUrl({ useV2: false, includeProviders: ['openai-codex'], url: 'https://models.dev/api.json' })).toBe('https://models.dev/api.json');
    expect(buildCatalogUrl({ useV2: true, includeProviders: [], url: 'http://127.0.0.1:1234/v2.json' })).toBe('http://127.0.0.1:1234/v2.json');
  });

  it('v2 catalog normalization handles nested text pricing, capabilities, protocol APIs and OAuth subscription providers', () => {
    const raw = {
      'openai-codex': { id: 'openai-codex', name: 'OpenAI Codex (ChatGPT plan)', env: ['CHATGPT_ACCESS_TOKEN'], doc: 'https://example.test/codex', models: {
        'gpt-codex-test': {
          id: 'gpt-codex-test', name: 'GPT Codex Test', type: 'chat', release_date: '2026-11-17',
          capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['low', 'high'] }, cache: { implicit: true } },
          modalities: { input: ['text', 'image/png'], output: ['text'] },
          limit: { context: 400000, output: 128000 },
          cost: { text: { input: { price: 2, cache: { read: 0.1, write: { '30m': 2.5, '12h': 5 } } }, output: { price: 10 } }, multipliers: [{ when: { service_tier: { equals: 'fast' } }, factor: { text: 2 } }] },
          api: { responses: { base_url: 'https://chatgpt.com/backend-api/codex', sdk: { aisdk: '@ai-sdk/openai' } } }, recommended_api: 'responses',
        },
      } },
      'anthropic-sub': { id: 'anthropic-sub', name: 'Anthropic', models: {
        'claude-test': {
          id: 'claude-test', name: 'Claude Test', type: 'chat', capabilities: { tools: { supported: true }, reasoning: { supported: true } },
          cost: { text: { input: { price: 5, cache: { read: 0.5, write: { '5m': 6.25, '1h': 10 } } }, output: { price: 25 } } },
          api: { messages: { base_url: 'https://api.anthropic.com/v1' }, 'chat-completions': { base_url: 'https://api.anthropic.com/v1' }, responses: { base_url: 'https://responses.example/v1' } },
        },
      } },
    };
    const providers = normalizeModelsDev(raw, 'v2');
    const codex = providers['openai-codex']!;
    expect(codex.sourceVersion).toBe('v2');
    expect(codex.defaultProtocol).toBe('openai-responses');
    expect(codex.defaultBaseUrls['openai-responses']).toBe('https://chatgpt.com/backend-api/codex');
    const model = codex.models['gpt-codex-test']!;
    expect(model).toMatchObject({ type: 'chat', reasoning: true, toolCall: true, attachment: true, contextWindow: 400000, maxOutputTokens: 128000 });
    expect(model.pricing).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, currency: 'USD', unit: 'per_million_tokens' });
    expect(model.apis['openai-responses']?.baseUrl).toBe('https://chatgpt.com/backend-api/codex');
    const anthropic = providers['anthropic-sub']!;
    expect(anthropic.defaultProtocol).toBe('anthropic');
    expect(anthropic.defaultBaseUrls).toMatchObject({
      anthropic: 'https://api.anthropic.com/v1', openai: 'https://api.anthropic.com/v1', 'openai-responses': 'https://responses.example/v1',
    });
    expect(anthropic.models['claude-test']!.pricing).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, currency: 'USD', unit: 'per_million_tokens' });
  });

  it('v1 catalog keeps every provider searchable and infers OpenAI compatibility from npm/api hints for the long tail', () => {
    const raw: Record<string, unknown> = {};
    for (let i = 0; i < 320; i++) {
      raw[`provider-${i}`] = { id: `provider-${i}`, name: `Provider ${i}`, npm: '@ai-sdk/openai-compatible', api: `https://provider-${i}.example/v1`, models: { [`m-${i}`]: { id: `m-${i}`, name: `Model ${i}`, cost: { input: 1, output: 2 } } } };
    }
    raw.groq = { id: 'groq', name: 'Groq', npm: '@ai-sdk/openai-compatible', api: 'https://api.groq.com/openai/v1', models: { llama: { id: 'llama', name: 'Llama', tool_call: true } } };
    raw.native = { id: 'native', name: 'Native Non-OpenAI', npm: '@ai-sdk/google', models: { gem: { id: 'gem', name: 'Gem' } } };
    const providers = normalizeModelsDev(raw, 'v1');
    expect(Object.keys(providers)).toHaveLength(322);
    expect(providers.groq).toMatchObject({ defaultProtocol: 'openai', apiHint: 'https://api.groq.com/openai/v1', defaultBaseUrls: { openai: 'https://api.groq.com/openai/v1' } });
    expect(providers['provider-319']!.defaultProtocol).toBe('openai');
    expect(providers['provider-0']!.models['m-0']!.pricing).toMatchObject({ input: 1, output: 2 });
    // A native-only provider without an OpenAI-compatible hint is still part of
    // the catalog/picker, but must be explicitly configured via custom URL/protocol.
    expect(providers.native).toMatchObject({ defaultProtocol: undefined, defaultBaseUrls: {} });
  });

  it('uses the provider api field as the default endpoint for Anthropic-compatible providers such as MiniMax', () => {
    const raw = {
      'minimax-cn-coding-plan': {
        id: 'minimax-cn-coding-plan', name: 'MiniMax Token Plan (minimax.cn)', npm: '@ai-sdk/anthropic',
        api: 'https://api.minimax.cn/anthropic/v1', env: ['MINIMAX_API_KEY'],
        models: { 'MiniMax-M2': { id: 'MiniMax-M2', name: 'MiniMax M2', tool_call: true } },
      },
      'minimax-cn': {
        id: 'minimax-cn', name: 'MiniMax (minimax.cn)', npm: '@ai-sdk/anthropic',
        api: 'https://api.minimax.cn/anthropic/v1', env: ['MINIMAX_API_KEY'],
        models: { 'MiniMax-M2': { id: 'MiniMax-M2', name: 'MiniMax M2', tool_call: true } },
      },
      'minimax-coding-plan': {
        id: 'minimax-coding-plan', name: 'MiniMax Token Plan (minimax.io)', npm: '@ai-sdk/anthropic',
        api: 'https://api.minimax.io/anthropic/v1', env: ['MINIMAX_API_KEY'],
        models: { 'MiniMax-M2': { id: 'MiniMax-M2', name: 'MiniMax M2', tool_call: true } },
      },
    };
    const v1 = normalizeModelsDev(raw, 'v1');
    for (const id of ['minimax-cn-coding-plan', 'minimax-cn']) {
      expect(v1[id]).toMatchObject({ defaultProtocol: 'anthropic', apiHint: 'https://api.minimax.cn/anthropic/v1', defaultBaseUrls: { anthropic: 'https://api.minimax.cn/anthropic/v1' } });
    }
    expect(v1['minimax-coding-plan']).toMatchObject({ defaultProtocol: 'anthropic', defaultBaseUrls: { anthropic: 'https://api.minimax.io/anthropic/v1' } });
    // OpenAI-compatible providers keep their existing default API hint behavior.
    const openaiHint = normalizeModelsDev({ groq: { id: 'groq', name: 'Groq', npm: '@ai-sdk/openai-compatible', api: 'https://api.groq.com/openai/v1', models: {} } }, 'v1');
    expect(openaiHint.groq).toMatchObject({ defaultProtocol: 'openai', defaultBaseUrls: { openai: 'https://api.groq.com/openai/v1' } });
    // v2's model-level API aggregation must not lose the provider-level default.
    const v2 = normalizeModelsDev({
      'minimax-cn': {
        id: 'minimax-cn', name: 'MiniMax (minimax.cn)', npm: '@ai-sdk/anthropic', api: 'https://api.minimax.cn/anthropic/v1',
        models: { 'MiniMax-M2': { id: 'MiniMax-M2', name: 'MiniMax M2', api: { messages: { base_url: 'https://api.minimax.cn/anthropic/v1' } } } },
      },
    }, 'v2');
    expect(v2['minimax-cn']).toMatchObject({ defaultProtocol: 'anthropic', defaultBaseUrls: { anthropic: 'https://api.minimax.cn/anthropic/v1' } });
  });

  it('repairs an older cached catalog entry whose Anthropic default endpoint was missing', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-cache-minimax-'));
    try {
      const cache = {
        source: 'models.dev-v1', endpoint: 'fixture', fetchedAt: Date.now(), includeProviders: [], stale: false, lastError: null,
        providers: {
          'minimax-cn-coding-plan': {
            id: 'minimax-cn-coding-plan', name: 'MiniMax Token Plan (minimax.cn)', env: ['MINIMAX_API_KEY'], npm: '@ai-sdk/anthropic',
            apiHint: 'https://api.minimax.cn/anthropic/v1', defaultProtocol: 'anthropic', defaultBaseUrls: {}, sourceVersion: 'v1', models: {},
          },
        },
      };
      await fs.writeFile(path.join(dir, 'models-dev-cache.json'), JSON.stringify(cache), 'utf8');
      const { CatalogManager } = await import('../src/catalog/modelsdev.js');
      const manager = new CatalogManager(dir, { useV2: false, includeProviders: [], ttlMs: 86_400_000, ttlHours: 24, url: 'fixture' });
      expect(await manager.loadCache()).toBe(true);
      expect(manager.getSnapshot().providers['minimax-cn-coding-plan']).toMatchObject({
        defaultProtocol: 'anthropic', defaultBaseUrls: { anthropic: 'https://api.minimax.cn/anthropic/v1' },
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('redacts literal secrets while preserving env references and can restore sentinels for editor saves', () => {
    const text = YAML.stringify({
      gateway: { client_keys: ['literal-client', '${ENV_CLIENT}'], admin_key: 'literal-admin', data_dir: './data' },
      providers: [{ id: 'custom', custom: true, base_url: 'http://x/v1', protocol: 'openai', api_key: 'literal-upstream', headers: { Authorization: 'Bearer literal-header-token', 'X-Plain': 'visible-value' }, credentials: { access_token: '${ENV_ACCESS}', refresh_token: 'literal-refresh' }, models: ['m'] }],
    });
    const redacted = redactedConfigYaml(text);
    expect(redacted).not.toContain('literal-client');
    expect(redacted).not.toContain('literal-admin');
    expect(redacted).not.toContain('literal-upstream');
    expect(redacted).not.toContain('literal-header-token');
    expect(redacted).not.toContain('literal-refresh');
    expect(redacted).toContain('${ENV_CLIENT}');
    expect(redacted).toContain('${ENV_ACCESS}');
    expect(redacted).toContain('visible-value');
    expect(redacted).toContain(SECRET_SENTINEL);
    const restored = restoreRedactedSecrets(YAML.parse(redacted), YAML.parse(text)) as any;
    expect(restored.gateway.client_keys).toEqual(['literal-client', '${ENV_CLIENT}']);
    expect(restored.gateway.admin_key).toBe('literal-admin');
    expect(restored.providers[0].api_key).toBe('literal-upstream');
    expect(restored.providers[0].headers.Authorization).toBe('Bearer literal-header-token');
    expect(restored.providers[0].headers['X-Plain']).toBe('visible-value');
    expect(restored.providers[0].credentials.refresh_token).toBe('literal-refresh');
    expect(() => restoreRedactedSecrets({ new_field: SECRET_SENTINEL }, {})).toThrow(ConfigValidationError);
  });

  it('rejects invalid configurations atomically with actionable messages', () => {
    const invalid = YAML.stringify({
      gateway: { port: 70000, client_keys: [], admin_key: '', request_timeout_ms: -1 },
      providers: [
        { id: 'openai', enabled_models: 42, weight: 0 },
        { id: 'openai', enabled_models: 'all' },
        { id: 'bad id', enabled_models: 'all' },
        { id: 'my-custom', custom: true, protocol: 'grpc', models: ['m'] },
        { id: 'other', custom: true, base_url: 'http://x', protocol: 'openai', models: [{ name: '' }], priority: 'high' },
        { id: 'dup-models', custom: true, base_url: 'http://x', protocol: 'openai', models: ['a', 'a'] },
      ],
      model_aliases: { a: 123 },
    });
    let caught: ConfigValidationError | null = null;
    try { parseConfigText(invalid, { env: {} }); } catch (error) { caught = error as ConfigValidationError; }
    expect(caught).toBeInstanceOf(ConfigValidationError);
    const joined = caught!.issues.join('\n');
    for (const expected of ['gateway.port', 'gateway.client_keys', 'gateway.request_timeout_ms', 'providers.openai.enabled_models', 'weight', 'duplicate id', 'providers[2].id', 'providers.my-custom.protocol', 'providers.my-custom.base_url', 'models[0].name', 'priority', 'duplicate model', 'model_aliases.a']) {
      expect(joined).toContain(expected);
    }
    expect(() => parseConfigText('providers: [', { env: {} })).toThrow(/Invalid YAML/);
    expect(() => parseConfigText('- just\n- a list\n', { env: {} })).toThrow(/root must be a YAML mapping/);
  });

  it('hot-reloads an externally edited YAML file through the watcher and keeps the last good config on invalid edits', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-config-watch-'));
    const file = path.join(dir, 'config.yaml');
    const base = { client_keys: ['client-watch-key'], admin_key: 'admin-watch-key', data_dir: './data' };
    const first = YAML.stringify({ gateway: base, providers: [{ id: 'external-one', custom: true, base_url: 'http://127.0.0.1:9000/v1', protocol: 'openai', api_key: 'k1', models: ['m1'] }] });
    const manager = await ConfigManager.load(file).catch(() => null);
    expect(manager).toBeNull(); // file does not exist yet
    await fs.writeFile(file, first, 'utf8');
    const live = await ConfigManager.load(file);
    live.watch();
    try {
      expect(live.getVersion()).toBe(1);
      expect(live.getConfig().providers.map((p) => p.id)).toEqual(['external-one']);
      const second = YAML.stringify({
        gateway: base,
        providers: [
          { id: 'external-one', custom: true, base_url: 'http://127.0.0.1:9000/v1', protocol: 'openai', api_key: 'k1', models: ['m1'] },
          { id: 'external-two', custom: true, base_url: 'http://127.0.0.1:9001/v1', protocol: 'anthropic', api_key: 'k2', models: ['m2'], priority: 5 },
        ],
      });
      await fs.writeFile(file, second, 'utf8');
      const deadline = Date.now() + 5000;
      while (live.getVersion() < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 60));
      expect(live.getVersion()).toBe(2);
      expect(live.getConfig().providers.map((p) => p.id)).toEqual(['external-one', 'external-two']);
      expect(live.getConfig().providers[1]).toMatchObject({ protocol: 'anthropic', priority: 5 });
      // An invalid external edit is rejected and does not replace the active version.
      await fs.writeFile(file, 'gateway:\n  client_keys: [unterminated\n', 'utf8');
      await new Promise((r) => setTimeout(r, 500));
      expect(live.getVersion()).toBe(2);
      expect(live.getConfig().providers).toHaveLength(2);
      expect(live.getLastError()).toBeTruthy();
      // A later valid edit loads normally again.
      const third = YAML.stringify({ gateway: base, providers: [{ id: 'external-three', custom: true, base_url: 'http://127.0.0.1:9002/v1', protocol: 'openai-responses', api_key: 'k3', models: ['m3'] }] });
      await fs.writeFile(file, third, 'utf8');
      const deadline2 = Date.now() + 5000;
      while (live.getVersion() < 3 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 60));
      expect(live.getVersion()).toBe(3);
      expect(live.getConfig().providers.map((p) => p.id)).toEqual(['external-three']);
      expect(live.getLastError()).toBeNull();
    } finally {
      live.stop();
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe('provider credentials, OAuth refresh and runtime readiness', () => {
  const baseCreds = (over: Partial<RuntimeCredentials>): RuntimeCredentials => ({
    apiKey: null, accessToken: null, refreshToken: null, expiresAtMs: null, tokenUrl: null, clientId: null, clientSecret: null, scope: null, accountId: null, refreshing: null, ...over,
  });

  it('uses x-api-key for an Anthropic API key but Bearer + oauth beta for a Claude OAuth token', async () => {
    const normal = await buildUpstreamAuth({ id: 'anthropic', protocol: 'anthropic', authStyle: 'x-api-key', custom: false, credentials: baseCreds({ apiKey: 'sk-ant-api03-normal' }) });
    expect(normal.headers).toEqual({ 'x-api-key': 'sk-ant-api03-normal', 'anthropic-version': '2023-06-01' });
    const viaAccess = await buildUpstreamAuth({ id: 'anthropic', protocol: 'anthropic', authStyle: 'x-api-key', custom: false, credentials: baseCreds({ accessToken: 'sk-ant-oat01-token' }) });
    expect(viaAccess.headers).toMatchObject({ Authorization: 'Bearer sk-ant-oat01-token', 'anthropic-beta': 'oauth-2025-04-20', 'anthropic-version': '2023-06-01' });
    expect(viaAccess.headers['x-api-key']).toBeUndefined();
    const viaKey = await buildUpstreamAuth({ id: 'anthropic', protocol: 'anthropic', authStyle: 'x-api-key', custom: false, credentials: baseCreds({ apiKey: 'sk-ant-oat01-from-key' }) });
    expect(viaKey.headers.Authorization).toBe('Bearer sk-ant-oat01-from-key');
  });

  it('uses Bearer access tokens for OAuth-only providers and supports auth: none for unauthenticated local servers', async () => {
    const codex = await buildUpstreamAuth({ id: 'openai-codex', protocol: 'openai-responses', authStyle: 'bearer', custom: false, credentials: baseCreds({ accessToken: 'chatgpt-access-token', accountId: 'acct-42' }) });
    expect(codex.headers).toEqual({ Authorization: 'Bearer chatgpt-access-token', 'chatgpt-account-id': 'acct-42' });
    const codexFromKey = await buildUpstreamAuth({ id: 'openai-chatgpt', protocol: 'openai-responses', authStyle: 'bearer', custom: false, credentials: baseCreds({ apiKey: 'oauth-access-pasted-in-api-key' }) });
    expect(codexFromKey.headers.Authorization).toBe('Bearer oauth-access-pasted-in-api-key');
    const none = await buildUpstreamAuth({ id: 'local', protocol: 'openai', authStyle: 'none', custom: true, credentials: baseCreds({}) });
    expect(none.headers).toEqual({});
    await expect(buildUpstreamAuth({ id: 'openai', protocol: 'openai', authStyle: 'bearer', custom: false, credentials: baseCreds({}) })).rejects.toThrow(CredentialError);
  });

  it('refreshes an expired OAuth access token with a generic refresh-token grant and rotates tokens in memory', async () => {
    const calls: Array<{ url: string; body: URLSearchParams; headers: Record<string, string> }> = [];
    const fakeFetch = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push({ url, body: new URLSearchParams(String(init?.body ?? '')), headers: init?.headers });
      return new Response(JSON.stringify({ access_token: 'fresh-access-token', refresh_token: 'rotated-refresh-token', expires_in: 3600, token_type: 'Bearer' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const creds = baseCreds({ accessToken: 'expired-access', refreshToken: 'old-refresh', clientId: 'client-123', clientSecret: 'client-secret', scope: 'user:profile offline_access', tokenUrl: 'https://oauth.example/token', expiresAtMs: Date.now() - 10_000 });
    const result = await buildUpstreamAuth({ id: 'anthropic', protocol: 'anthropic', authStyle: 'bearer', custom: false, credentials: creds }, fakeFetch);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://oauth.example/token');
    expect(calls[0]!.body.get('grant_type')).toBe('refresh_token');
    expect(calls[0]!.body.get('refresh_token')).toBe('old-refresh');
    expect(calls[0]!.body.get('client_id')).toBe('client-123');
    expect(calls[0]!.body.get('client_secret')).toBe('client-secret');
    expect(calls[0]!.body.get('scope')).toBe('user:profile offline_access');
    expect(result.headers.Authorization).toBe('Bearer fresh-access-token');
    expect(creds.accessToken).toBe('fresh-access-token');
    expect(creds.refreshToken).toBe('rotated-refresh-token');
    expect(creds.expiresAtMs).toBeGreaterThan(Date.now() + 3_000_000);
    // A non-expired token is used without a network refresh.
    const before = calls.length;
    await ensureFreshCredential(creds, true, fakeFetch);
    expect(calls.length).toBe(before);
    // Refresh errors are sanitized to a retryable credential error without exposing the token.
    const bad = baseCreds({ accessToken: 'expired', refreshToken: 'secret-refresh-value', tokenUrl: 'https://oauth.example/token', expiresAtMs: Date.now() - 1000 });
    const failing = (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as unknown as typeof fetch;
    await expect(ensureFreshCredential(bad, true, failing)).rejects.toThrow(/HTTP 400/);
    expect(bad.refreshing).toBeNull();
  });

  it('resolves models.dev provider metadata without overrides and keeps unconfigured/unknown providers out of usable routes', () => {
    const catalog: CatalogSnapshot = {
      source: 'models.dev-v1', endpoint: 'fixture', fetchedAt: Date.now(), stale: false, lastError: null, includeProviders: [],
      providers: {
        openai: { id: 'openai', name: 'OpenAI', env: [], apiHint: 'https://api.openai.com/v1', npm: '@ai-sdk/openai-compatible', defaultProtocol: 'openai', defaultBaseUrls: { openai: 'https://api.openai.com/v1' }, sourceVersion: 'v1', models: {
          'gpt-x': { id: 'gpt-x', name: 'GPT X', type: 'chat', reasoning: true, toolCall: true, attachment: false, pricing: { input: 1, output: 2, currency: 'USD', unit: 'per_million_tokens' }, deprecated: false, apis: {}, source: 'models.dev' },
        } },
        anthropic: { id: 'anthropic', name: 'Anthropic', env: [], npm: '@ai-sdk/anthropic', defaultProtocol: 'anthropic', defaultBaseUrls: {}, sourceVersion: 'v1', models: {
          'claude-x': { id: 'claude-x', name: 'Claude X', type: 'chat', reasoning: true, toolCall: true, attachment: false, pricing: null, deprecated: false, apis: {}, source: 'models.dev' },
        } },
      },
    };
    const text = configText({
      providers: [
        { id: 'openai', credentials: { api_key: 'k-openai' }, enabled_models: 'all' },
        { id: 'anthropic', credentials: { api_key: '' }, enabled_models: ['claude-x'] },
        { id: 'missing-provider', credentials: { api_key: 'x' }, enabled_models: 'all' },
        { id: 'local-unauth', custom: true, base_url: 'http://127.0.0.1:8000/v1', protocol: 'openai', auth: 'none', models: ['qwen'] },
      ],
    });
    const config = parseConfigText(text, { env: {} });
    const router = buildRouter(config, catalog);
    expect(router.resolveModel('gpt-x')).toMatchObject({ candidates: [{ provider: { id: 'openai', baseUrl: 'https://api.openai.com/v1', protocol: 'openai' }, model: { upstreamId: 'gpt-x' } }] });
    // Anthropic is known to the catalog but has no resolved credential, so it is not advertised.
    expect(router.resolveModel('claude-x')).toBeNull();
    const anthropicRuntime = router.providers.get('anthropic')!;
    expect(anthropicRuntime.ready).toBe(false);
    expect(anthropicRuntime.issues.join(' ')).toContain('No credential configured');
    expect(anthropicRuntime.protocol).toBe('anthropic');
    // Built-in official endpoints apply when models.dev v1 has no api hint at all.
    expect(anthropicRuntime.baseUrl).toBe('https://api.anthropic.com/v1');
    const missing = router.providers.get('missing-provider')!;
    expect(missing.ready).toBe(false);
    expect(missing.issues.join(' ')).toContain('was not found in the models.dev v1 catalog');
    // auth: none makes a keyless local server usable.
    const local = router.providers.get('local-unauth')!;
    expect(local).toMatchObject({ ready: true, authStyle: 'none', baseUrl: 'http://127.0.0.1:8000/v1' });
    expect(router.resolveModel('qwen')?.candidates[0]?.provider.id).toBe('local-unauth');
    const ids = (router.listModels('openai') as any).data.map((m: any) => m.id);
    expect(ids).toEqual(['gpt-x', 'qwen']);
  });

  it('routes an explicit subset chosen from a live probe, including supplemental models missing from the catalog', () => {
    const catalog: CatalogSnapshot = {
      source: 'models.dev-v1', endpoint: 'fixture', fetchedAt: Date.now(), stale: false, lastError: null, includeProviders: [],
      providers: {
        openai: { id: 'openai', name: 'OpenAI', env: [], npm: '@ai-sdk/openai-compatible', defaultProtocol: 'openai', defaultBaseUrls: { openai: 'https://api.openai.com/v1' }, sourceVersion: 'v1', models: {
          'gpt-x': { id: 'gpt-x', name: 'GPT X', type: 'chat', reasoning: true, toolCall: true, attachment: false, pricing: { input: 1, output: 2, currency: 'USD', unit: 'per_million_tokens' }, deprecated: false, apis: {}, source: 'models.dev' },
          'gpt-unselected': { id: 'gpt-unselected', name: 'GPT Unselected', type: 'chat', reasoning: false, toolCall: true, attachment: false, pricing: { input: 1, output: 2, currency: 'USD', unit: 'per_million_tokens' }, deprecated: false, apis: {}, source: 'models.dev' },
        } },
      },
    };
    // Shape written by the simplified Add/Edit dialog after probing a provider:
    // explicit selected catalog IDs + supplemental definitions for live IDs
    // that models.dev does not know yet.
    const text = configText({ providers: [{ id: 'openai', credentials: { api_key: 'k' }, enabled_models: ['gpt-x', 'live-only-model'], models: [{ name: 'live-only-model', display_name: 'Live Only', reasoning: true, tool_call: true }] }] });
    const config = parseConfigText(text, { env: {} });
    const router = buildRouter(config, catalog);
    const enabled = (router.listModels('openai') as any).data;
    expect(enabled.map((m: any) => m.id)).toEqual(expect.arrayContaining(['gpt-x', 'live-only-model']));
    expect(enabled.map((m: any) => m.id)).not.toContain('gpt-unselected');
    const live = router.resolveModel('live-only-model');
    expect(live?.candidates[0]?.provider.id).toBe('openai');
    expect(live?.candidates[0]?.model).toMatchObject({ upstreamId: 'live-only-model', pricing: null });
    expect(live?.candidates[0]?.model.catalog).toMatchObject({ name: 'Live Only', reasoning: true, toolCall: true, source: 'custom' });
  });
});
