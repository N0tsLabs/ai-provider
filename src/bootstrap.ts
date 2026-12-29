import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface EnvBootstrapResult {
  path: string;
  created: boolean;
}

export interface ConfigBootstrapResult {
  path: string;
  created: boolean;
}

/**
 * Generate a strong gateway client key. This is a client credential, never the
 * admin password: the admin password is chosen by the user in the first-run UI.
 */
export function generateClientKey(): string {
  return `gw_client_${crypto.randomBytes(24).toString('base64url')}`;
}

export function defaultEnvText(clientKey: string): string {
  return [
    '# AI 控制室 · AI Provider Gateway 首次启动自动生成',
    '# 本文件包含网关密钥，请勿提交或公开分享。',
    '',
    '# 网关监听端口：需要改端口时只改这里并重启。',
    'GATEWAY_PORT=8787',
    '',
    '# Docker Compose 发布到宿主机的端口（容器内部始终监听 8787）。',
    'GATEWAY_BIND_PORT=8787',
    '',
    '# 客户端调用网关使用的密钥，可在管理面板「接入地址」中复制。',
    `GATEWAY_CLIENT_KEY=${clientKey}`,
    '',
    '# 添加上游服务商后，可按需在 config.yaml 中引用并在下面填写上游凭据：',
    '# OPENAI_API_KEY=',
    '# ANTHROPIC_API_KEY=',
    '',
  ].join('\n');
}

/** Minimal runnable config. Ports live in .env; admin auth is initialized in the browser. */
export function defaultConfigText(): string {
  return [
    '# AI 控制室 · AI Provider Gateway',
    '# 本文件保存服务商与模型等业务配置，由管理面板自动维护，通常不需要手动编辑。',
    '# 端口与客户端密钥在 .env 中修改；管理员密码在首次打开网页时设置。',
    '',
    'providers: []',
    '',
  ].join('\n');
}

function writeExclusive(file: string, content: string, mode: number): boolean {
  try {
    fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx', mode });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
    throw error;
  }
}

/** Create .env only when absent. Existing files are never overwritten. */
export function ensureEnvFile(cwd = process.cwd()): EnvBootstrapResult {
  const file = path.resolve(cwd, '.env');
  if (fs.existsSync(file)) return { path: file, created: false };
  const created = writeExclusive(file, defaultEnvText(generateClientKey()), 0o600);
  return { path: file, created };
}

/** Create a minimal config.yaml only when absent. Existing files are never overwritten. */
export function ensureConfigFile(configPath: string): ConfigBootstrapResult {
  const file = path.resolve(configPath);
  if (fs.existsSync(file)) return { path: file, created: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const created = writeExclusive(file, defaultConfigText(), 0o600);
  return { path: file, created };
}
