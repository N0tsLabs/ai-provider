import { describe, expect, it } from 'vitest';
import { extractClientIdentity } from '../src/providers/clientIdentity.js';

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
