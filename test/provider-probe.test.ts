import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { normalizeModelsDev } from '../src/catalog/modelsdev.js';
import { parseConfigText } from '../src/config/config.js';
import { probeUpstreamModels } from '../src/providers/probe.js';
import { buildRouter } from '../src/providers/router.js';
import type { CatalogSnapshot } from '../src/types.js';

describe('known-provider connectivity probe', () => {
  it('finds the MiniMax Anthropic-compatible default API endpoint from the catalog and sends x-api-key', async () => {
    const providers = normalizeModelsDev({
      'minimax-cn-coding-plan': {
        id: 'minimax-cn-coding-plan', name: 'MiniMax Token Plan (minimax.cn)', npm: '@ai-sdk/anthropic',
        api: 'https://api.minimax.cn/anthropic/v1', env: ['MINIMAX_API_KEY'],
        models: { 'MiniMax-M2': { id: 'MiniMax-M2', name: 'MiniMax M2', tool_call: true } },
      },
    }, 'v1');
    const catalog: CatalogSnapshot = {
      source: 'models.dev-v1', endpoint: 'fixture', fetchedAt: Date.now(), includeProviders: [], stale: false, lastError: null, providers,
    };
    const config = parseConfigText(YAML.stringify({ gateway: { client_keys: ['gw'], data_dir: './data' }, providers: [] }), { env: {} });
    const router = buildRouter(config, catalog);
    let requestUrl = '';
    let requestHeaders: Record<string, string> = {};
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requestUrl = String(url);
      requestHeaders = init?.headers as Record<string, string>;
      return new Response(JSON.stringify({ data: [{ id: 'MiniMax-M2', display_name: 'MiniMax M2' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const result = await probeUpstreamModels({ mode: 'known', providerId: 'minimax-cn-coding-plan', apiKey: 'mm-test-key' }, router, catalog, fakeFetch);
    expect(requestUrl).toBe('https://api.minimax.cn/anthropic/v1/models');
    expect(requestHeaders['x-api-key']).toBe('mm-test-key');
    expect(requestHeaders['anthropic-version']).toBe('2023-06-01');
    expect(requestHeaders.authorization).toBeUndefined();
    expect(result.models).toEqual([{ id: 'MiniMax-M2', name: 'MiniMax M2', known: true }]);
  });
});
