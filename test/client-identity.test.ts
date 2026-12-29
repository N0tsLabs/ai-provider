import { describe, expect, it } from 'vitest';
import { extractClientIdentity } from '../src/providers/clientIdentity.js';
import { GatewayDatabase } from '../src/storage/database.js';

describe('client identity from request headers', () => {
  it('recognizes WorkBuddy and captures only safe vendor/trace headers', () => {
    const headers: any = {
      'user-agent': 'WorkBuddy/3.1.4 (Windows; x64)',
      authorization: 'Bearer gw-secret-key',
      'x-api-key': 'upstream-secret',
      cookie: 'session=private',
      'x-workbuddy-workspace': 'team-alpha',
      'x-client-request-id': 'client-req-001',
      'x-session-id': 'wb-session-7',
      'x-auth-token': 'must-not-store',
      'x-custom-secret': 'must-not-store-either',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      originator: 'codex_cli_rs/0.50.0',
      'anthropic-beta': 'ignored-not-x',
      'cf-ipcountry': 'CN',
    };
    const id = extractClientIdentity(headers, '::ffff:127.0.0.1');
    expect(id).toMatchObject({ name: 'WorkBuddy', version: '3.1.4', userAgent: 'WorkBuddy/3.1.4 (Windows; x64)', ip: '127.0.0.1' });
    expect(id.meta).toMatchObject({
      'x-workbuddy-workspace': 'team-alpha',
      'x-client-request-id': 'client-req-001',
      'x-session-id': 'wb-session-7',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      originator: 'codex_cli_rs/0.50.0',
      'cf-ipcountry': 'CN',
    });
    expect(Object.keys(id.meta)).not.toContain('authorization');
    expect(Object.keys(id.meta)).not.toContain('x-api-key');
    expect(Object.keys(id.meta)).not.toContain('cookie');
    expect(Object.keys(id.meta)).not.toContain('x-auth-token');
    expect(Object.keys(id.meta)).not.toContain('x-custom-secret');
    expect(JSON.stringify(id)).not.toContain('gw-secret-key');
    expect(JSON.stringify(id)).not.toContain('must-not-store');
  });

  it('honors explicit application headers before UA/originator and captures their versions', () => {
    const id = extractClientIdentity({ 'user-agent': 'curl/8.5.0', 'x-client-name': 'My Internal Agent', 'x-client-version': '9.2.0', 'x-title': 'Other Title', 'x-source': 'desktop' }, '10.0.0.8');
    expect(id).toMatchObject({ name: 'My Internal Agent', version: '9.2.0', ip: '10.0.0.8' });
    expect(id.meta).toMatchObject({ 'x-client-name': 'My Internal Agent', 'x-client-version': '9.2.0', 'x-title': 'Other Title', 'x-source': 'desktop' });
    const titleOnly = extractClientIdentity({ 'user-agent': 'node', 'x-title': 'WorkBuddy Console' }, null);
    expect(titleOnly.name).toBe('WorkBuddy Console');
  });

  it('maps common AI coding clients, official SDKs and generic product tokens', () => {
    expect(extractClientIdentity({ 'user-agent': 'claude-cli/2.1.0 (external, cli)' }, null)).toMatchObject({ name: 'Claude Code', version: '2.1.0' });
    expect(extractClientIdentity({ 'user-agent': 'codex_cli_rs/0.42.0' }, null)).toMatchObject({ name: 'Codex CLI', version: '0.42.0' });
    expect(extractClientIdentity({ originator: 'codex_cli_rs/0.50.0' }, null)).toMatchObject({ name: 'Codex CLI', version: '0.50.0' });
    expect(extractClientIdentity({ 'user-agent': 'OpenAI/JS 6.2.0', 'x-stainless-lang': 'js', 'x-stainless-package-version': '6.2.0', 'x-stainless-runtime': 'node', 'x-stainless-os': 'Windows' }, null)).toMatchObject({ name: 'OpenAI Node SDK', version: '6.2.0' });
    expect(extractClientIdentity({ 'user-agent': 'Anthropic/Python 0.68.0', 'x-stainless-lang': 'python' }, null)).toMatchObject({ name: 'Anthropic Python SDK', version: '0.68.0' });
    expect(extractClientIdentity({ 'user-agent': 'custom-agent/1.7.2' }, null)).toMatchObject({ name: 'custom-agent', version: '1.7.2' });
    expect(extractClientIdentity({}, null)).toMatchObject({ name: '未知客户端', version: null, userAgent: null, ip: null });
  });

  it('recognizes DeepSeek Harness from its application UA instead of the OpenAI SDK headers', () => {
    const ua = 'deepseek-harness/0.4.0-rc.2 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/desktop';
    const id = extractClientIdentity({
      'user-agent': ua,
      'x-stainless-lang': 'js',
      'x-stainless-package-version': '6.2.0',
      'x-stainless-runtime': 'node',
      'x-stainless-os': 'Windows',
    }, '127.0.0.1');
    expect(id).toMatchObject({ name: 'DeepSeek Harness', version: '0.4.0-rc.2', userAgent: ua, ip: '127.0.0.1' });
    expect(id.meta['x-stainless-lang']).toBe('js');
    // Even without an explicit x-title, the product UA must win over Stainless headers.
    const withoutTitle = extractClientIdentity({ 'user-agent': ua, 'x-stainless-lang': 'js', 'x-stainless-package-version': '6.2.0' }, null);
    expect(withoutTitle).toMatchObject({ name: 'DeepSeek Harness', version: '0.4.0-rc.2' });
  });

  it('recognizes a broad set of common AI coding tools and desktop agents by their real UA identifiers', () => {
    const cases: Array<[string, string, string | null]> = [
      ['GitHubCopilotChat/0.35.0', 'GitHub Copilot', '0.35.0'],
      ['GitHub Copilot/1.0.0', 'GitHub Copilot', '1.0.0'],
      ['MiniMaxCode', 'MiniMax Code', null],
      ['pi/0.73.1 (linux; bun/1.3.0; x64)', 'Pi', '0.73.1'],
      ['pi-coding-agent', 'Pi', null],
      ['command-code/1.100.3', 'Command Code', '1.100.3'],
      ['opencode/1.19.6', 'OpenCode', '1.19.6'],
      ['QwenCode/0.28.4 (linux; x64)', 'Qwen Code', '0.28.4'],
      ['GeminiCLI/0.71.1 (linux; x64) google-api-nodejs-client/9.15.1', 'Gemini CLI', '0.71.1'],
      ['grok-pager/1.0.92 grok-shell/1.0.92 (linux; x86_64)', 'Grok CLI', '1.0.92'],
      ['antigravity/hub/2.23.0 windows/amd64', 'Antigravity', '2.23.0'],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Antigravity/2.23.0 Chrome/138.0.7204.235 Electron/37.3.1 Safari/537.36', 'Antigravity', '2.23.0'],
      ['Cline/4.1.27', 'Cline', '4.1.27'],
      ['KiloCode/4.1.0', 'Kilo Code', '4.1.0'],
      ['Aider/0.86.2', 'Aider', '0.86.2'],
      ['Goose/1.0.0', 'Goose', '1.0.0'],
      ['Zed/0.215.3', 'Zed', '0.215.3'],
      ['Msty/1.2.0', 'Msty', '1.2.0'],
      ['ChatGPT/1.2026.100', 'ChatGPT', '1.2026.100'],
    ];
    for (const [ua, name, version] of cases) {
      expect(extractClientIdentity({ 'user-agent': ua }, null), ua).toMatchObject({ name, version, userAgent: ua });
    }
  });

  it('keeps unknown application User-Agents visible, while using SDK headers only for generic runtime UAs', () => {
    const customUa = 'my-internal-agent/2.1.0 (Linux; x64)';
    expect(extractClientIdentity({
      'user-agent': customUa,
      'x-stainless-lang': 'js',
      'x-stainless-package-version': '6.2.0',
    }, null)).toMatchObject({ name: 'my-internal-agent', version: '2.1.0', userAgent: customUa });
    const unversioned = 'Acme Coding Agent';
    expect(extractClientIdentity({ 'user-agent': unversioned, 'x-stainless-lang': 'js' }, null)).toMatchObject({ name: unversioned, version: null, userAgent: unversioned });
    expect(extractClientIdentity({ 'user-agent': 'node', 'x-stainless-lang': 'js', 'x-stainless-package-version': '6.2.0' }, null)).toMatchObject({ name: 'Stainless SDK (js)', version: '6.2.0' });
    // Browser-style Electron UAs with a real product token are not reduced to "Mozilla/5.0".
    expect(extractClientIdentity({ 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Cursor/0.50.3 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36' }, null)).toMatchObject({ name: 'Cursor', version: '0.50.3' });
  });

  it('uses known vendor integration headers when a CLI sends a generic SDK User-Agent', () => {
    expect(extractClientIdentity({ 'user-agent': 'OpenAI/JS 6.2.0', 'x-command-code-version': '1.100.3' }, null)).toMatchObject({ name: 'Command Code', version: '1.100.3' });
    expect(extractClientIdentity({ 'user-agent': 'OpenAI/JS 6.2.0', 'x-opencode-session': 'session-demo' }, null)).toMatchObject({ name: 'OpenCode', version: null });
    expect(extractClientIdentity({ 'user-agent': 'OpenAI/JS 6.2.0', 'x-dashscope-useragent': 'QwenCode/0.28.4 (linux; x64)' }, null)).toMatchObject({ name: 'Qwen Code', version: '0.28.4' });
    expect(extractClientIdentity({ 'user-agent': 'OpenAI/JS 6.2.0', 'x-grok-client-identifier': 'grok-pager', 'x-grok-client-version': '1.0.92' }, null)).toMatchObject({ name: 'Grok CLI', version: '1.0.92' });
  });

  it('reclassifies legacy SDK/unknown log rows from their stored User-Agent without touching known rows', () => {
    const db = new GatewayDatabase(':memory:');
    try {
      const ua = 'deepseek-harness/0.4.0-rc.2 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/desktop';
      const base = {
        ts: 1, completedAt: 2, clientProtocol: 'openai-chat', surface: 'gateway', providerId: 'openai', providerName: 'OpenAI',
        resolvedModel: 'gpt-5.4', upstreamProtocol: 'openai', requestedModel: 'gpt-5.4', stream: false, statusCode: 200, outcome: 'success' as const,
        latencyMs: 10, attempts: [], clientIp: '127.0.0.1',
      };
      db.recordRequest({ ...base, requestId: 'legacy-dsh', clientName: 'Stainless SDK (js)', clientVersion: '6.2.0', userAgent: ua, clientMeta: { 'x-stainless-lang': 'js', 'x-stainless-package-version': '6.2.0' } });
      db.recordRequest({ ...base, requestId: 'legacy-unknown', clientName: '未知客户端', clientVersion: null, userAgent: 'my-internal-agent/2.1.0 (Linux; x64)', clientMeta: {} });
      db.recordRequest({ ...base, requestId: 'already-known', clientName: 'WorkBuddy', clientVersion: '3.1.4', userAgent: 'WorkBuddy/3.1.4 (Windows; x64)', clientMeta: {} });
      expect(db.reclassifyLegacyClientIdentities()).toBe(2);
      expect(db.getLog(1)).toMatchObject({ requestId: 'legacy-dsh', clientName: 'DeepSeek Harness', clientVersion: '0.4.0-rc.2', userAgent: ua });
      expect(db.getLog(2)).toMatchObject({ requestId: 'legacy-unknown', clientName: 'my-internal-agent', clientVersion: '2.1.0' });
      expect(db.getLog(3)).toMatchObject({ requestId: 'already-known', clientName: 'WorkBuddy', clientVersion: '3.1.4' });
      // The backfill is idempotent: no further rows are rewritten.
      expect(db.reclassifyLegacyClientIdentities()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('uses the socket IP first and falls back to forwarded headers; bounds header values and count', () => {
    expect(extractClientIdentity({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, '192.168.1.5').ip).toBe('192.168.1.5');
    expect(extractClientIdentity({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, null).ip).toBe('203.0.113.9');
    const headers: any = { 'x-big': 'x'.repeat(2000) };
    for (let i = 0; i < 80; i++) headers[`x-tool-${i}`] = `value-${i}`;
    const id = extractClientIdentity(headers, null);
    expect(Object.keys(id.meta).length).toBeLessThanOrEqual(48);
    expect(id.meta['x-big']!.length).toBeLessThanOrEqual(400);
  });
});
