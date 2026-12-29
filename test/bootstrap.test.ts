import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureConfigFile, ensureEnvFile } from '../src/bootstrap.js';
import { parseConfigText } from '../src/config/config.js';
import { createRuntime } from '../src/app.js';
import { makeTempDir } from './helpers.js';

describe('first-start local file generation', () => {
  it('creates .env and a minimal config.yaml with a random client key and no default admin password', async () => {
    const tmp = await makeTempDir('gateway-bootstrap-');
    try {
      const envResult = ensureEnvFile(tmp);
      expect(envResult).toMatchObject({ path: path.join(tmp, '.env'), created: true });
      const envText = await fs.readFile(envResult.path, 'utf8');
      const keyMatch = /^GATEWAY_CLIENT_KEY=(gw_client_[A-Za-z0-9_-]+)$/m.exec(envText);
      expect(keyMatch?.[1]).toBeTruthy();
      const clientKey = keyMatch![1]!;
      expect(clientKey.length).toBeGreaterThan(40);
      expect(envText).toContain('GATEWAY_PORT=8787');
      expect(envText).not.toContain('GATEWAY_ADMIN_KEY');

      const configPath = path.join(tmp, 'config.yaml');
      const configResult = ensureConfigFile(configPath);
      expect(configResult).toMatchObject({ path: configPath, created: true });
      const configText = await fs.readFile(configPath, 'utf8');
      expect(configText).toContain('providers: []');
      expect(configText).not.toContain('GATEWAY_CLIENT_KEY');
      expect(configText).not.toContain('admin_key');
      expect(configText).not.toMatch(/\bport:/);
      expect(configText).not.toMatch(/\bgateway:/);

      const parsed = parseConfigText(configText, { sourcePath: configPath, env: { GATEWAY_CLIENT_KEY: clientKey } });
      expect(parsed.settings.clientKeys).toEqual([clientKey]);
      expect(parsed.settings).not.toHaveProperty('adminKey');
      expect(parsed.settings.port).toBe(8787);
      expect(parsed.settings.dataDir).toBe(path.join(tmp, 'data'));
      expect(parsed.providers).toEqual([]);
      // Port changes belong in .env (GATEWAY_PORT), not in the generated YAML.
      const overridden = parseConfigText(configText, { sourcePath: configPath, env: { GATEWAY_CLIENT_KEY: clientKey, GATEWAY_PORT: '9123' } });
      expect(overridden.settings.port).toBe(9123);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('never overwrites existing .env or config.yaml files and can create config in a nested directory', async () => {
    const tmp = await makeTempDir('gateway-bootstrap-existing-');
    try {
      const envPath = path.join(tmp, '.env');
      const configPath = path.join(tmp, 'config.yaml');
      await fs.writeFile(envPath, 'GATEWAY_PORT=9999\n', 'utf8');
      await fs.writeFile(configPath, 'gateway:\n  client_keys: [existing]\n', 'utf8');
      expect(ensureEnvFile(tmp)).toMatchObject({ created: false });
      expect(ensureConfigFile(configPath)).toMatchObject({ created: false });
      expect(await fs.readFile(envPath, 'utf8')).toBe('GATEWAY_PORT=9999\n');
      expect(await fs.readFile(configPath, 'utf8')).toBe('gateway:\n  client_keys: [existing]\n');

      const nested = path.join(tmp, 'nested', 'config', 'config.yaml');
      expect(ensureConfigFile(nested)).toMatchObject({ path: nested, created: true });
      expect(await fs.readFile(nested, 'utf8')).toContain('providers: []');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('boots the gateway runtime from the bare minimal config without a gateway YAML section', async () => {
    const tmp = await makeTempDir('gateway-bootstrap-runtime-');
    const original = process.env.GATEWAY_CLIENT_KEY;
    process.env.GATEWAY_CLIENT_KEY = 'gw_bootstrap_runtime_key_1234567890';
    let runtime: Awaited<ReturnType<typeof createRuntime>> | null = null;
    try {
      const configPath = path.join(tmp, 'config.yaml');
      expect(ensureConfigFile(configPath).created).toBe(true);
      runtime = await createRuntime({ configPath, watchConfig: false, logger: false, startCatalog: false });
      expect(runtime.configManager.getConfig().providers).toEqual([]);
      expect(runtime.configManager.getConfig().settings.clientKeys).toEqual(['gw_bootstrap_runtime_key_1234567890']);
      expect(runtime.configManager.getConfig().settings.port).toBe(8787);
      expect(runtime.adminAuth.status()).toEqual({ initialized: false, method: null, setupRequired: true });
      expect(runtime.getRouter().models).toEqual([]);
    } finally {
      await runtime?.close().catch(() => undefined);
      if (original === undefined) delete process.env.GATEWAY_CLIENT_KEY; else process.env.GATEWAY_CLIENT_KEY = original;
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
