import dotenv from 'dotenv';
import path from 'node:path';
import { createRuntime } from './app.js';
import { ensureConfigFile, ensureEnvFile } from './bootstrap.js';

async function main(): Promise<void> {
  let envResult;
  let configResult;
  try {
    envResult = ensureEnvFile(process.cwd());
    dotenv.config({ path: envResult.path, override: false, quiet: true });
  } catch (error) {
    console.error(`[gateway] Failed to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const configPath = path.resolve(process.env.CONFIG_FILE || 'config.yaml');
  try {
    configResult = ensureConfigFile(configPath);
  } catch (error) {
    console.error(`[gateway] Failed to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  if (envResult.created) console.log('[gateway] 已生成默认 .env：客户端密钥已随机生成，端口可在 .env 中修改。');
  if (configResult.created) console.log('[gateway] 已生成默认 config.yaml：请打开管理面板设置管理员密码并添加服务商。');
  let runtime;
  try {
    runtime = await createRuntime({
      configPath,
      logger: process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : false,
    });
  } catch (error) {
    console.error(`[gateway] Failed to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const { app, configManager, catalog, gateway } = runtime;
  const settings = configManager.getConfig().settings;
  configManager.on('restart-required', () => {
    console.warn('[gateway] gateway.host / gateway.port / gateway.data_dir changed in the config; provider changes are already live, but restart the process to apply listener/storage changes.');
  });
  configManager.on('reload-error', (message: string) => {
    console.warn(`[gateway] Config reload rejected; keeping last good config: ${message}`);
  });
  configManager.on('reloaded', (next) => {
    console.log(`[gateway] Configuration hot-reloaded (version ${configManager.getVersion()}): ${next.providers.length} provider(s) configured.`);
  });
  catalog.on('warning', (message: string) => console.warn(`[gateway] ${message}`));
  try {
    await app.listen({ host: settings.host, port: settings.port });
  } catch (error) {
    console.error(`[gateway] Could not bind ${settings.host}:${settings.port}: ${error instanceof Error ? error.message : String(error)}`);
    await runtime.close();
    process.exitCode = 1;
    return;
  }
  const cat = catalog.status();
  console.log(`[gateway] AI Provider Gateway is listening on http://${settings.host}:${settings.port}`);
  console.log(`[gateway] OpenAI-compatible base URL: http://localhost:${settings.port}/v1`);
  console.log(`[gateway] Anthropic-compatible base URL: http://localhost:${settings.port}  (SDK appends /v1/messages)`);
  console.log(`[gateway] Admin panel: http://localhost:${settings.port}/admin`);
  const adminState = runtime.adminAuth.status(settings.adminKey);
  if (adminState.setupRequired) {
    console.log(`[gateway] 管理员密码尚未设置：首次打开 ${`http://localhost:${settings.port}/admin`} 时在网页中自行设置。`);
  } else if (adminState.method === 'password') {
    console.log('[gateway] 管理员密码已设置（本地加盐哈希验证）。');
  }
  console.log(`[gateway] Catalog: ${cat.source} from ${cat.endpoint}; ${cat.providerCount} providers / ${cat.modelCount} models${cat.stale ? ' (STALE)' : ''}`);
  for (const p of runtime.getRouter().providers.values()) {
    console.log(`[gateway] Provider ${p.id}: ${p.ready ? `ready, ${p.models.length} model(s)` : `NOT READY — ${p.issues.join('; ')}`}`);
  }
  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.log(`\n[gateway] ${signal} received, shutting down...`);
    gateway.clearCooldowns();
    await runtime.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
