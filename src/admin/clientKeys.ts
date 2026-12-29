import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const CLIENT_KEY_MIN_LENGTH = 8;
export const CLIENT_KEY_MAX_LENGTH = 256;
const VALID_CLIENT_KEY = /^[\x21-\x7E]+$/;

export class ClientKeyError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ClientKeyError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface StoredClientKeys { version: 1; keys: string[]; updatedAt: string }

/** Editable gateway API key(s). Overrides the env/config fallback once changed in the UI. */
export class ClientKeyStore {
  readonly file: string;
  private stored: StoredClientKeys | null = null;
  private initialized = false;
  constructor(dataDir: string) { this.file = path.join(path.resolve(dataDir), 'client-keys.json'); }

  async init(): Promise<void> {
    if (this.initialized) return;
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, 'utf8')) as Partial<StoredClientKeys>;
      if (parsed.version !== 1 || !Array.isArray(parsed.keys) || parsed.keys.length === 0 || !parsed.keys.every((key) => typeof key === 'string' && this.valid(key))) {
        throw new ClientKeyError(500, 'client_keys_corrupt', '网关客户端密钥文件损坏。请恢复备份或删除 data/client-keys.json 后重启。');
      }
      this.stored = { version: 1, keys: parsed.keys, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
    this.initialized = true;
  }

  private valid(key: string): boolean {
    const length = Buffer.byteLength(key, 'utf8');
    return VALID_CLIENT_KEY.test(key) && length >= CLIENT_KEY_MIN_LENGTH && length <= CLIENT_KEY_MAX_LENGTH;
  }

  effectiveKeys(fallback: string[]): string[] {
    return this.stored ? [...this.stored.keys] : [...fallback];
  }

  async update(key: string, fallback: string[]): Promise<string[]> {
    if (!this.initialized) await this.init();
    const trimmed = typeof key === 'string' ? key.trim() : '';
    if (trimmed.length < CLIENT_KEY_MIN_LENGTH) {
      throw new ClientKeyError(400, 'client_key_too_short', `网关 Key 至少需要 ${CLIENT_KEY_MIN_LENGTH} 位。`);
    }
    if (Buffer.byteLength(trimmed, 'utf8') > CLIENT_KEY_MAX_LENGTH) {
      throw new ClientKeyError(400, 'client_key_too_long', `网关 Key 不能超过 ${CLIENT_KEY_MAX_LENGTH} 个字符。`);
    }
    if (!VALID_CLIENT_KEY.test(trimmed)) {
      throw new ClientKeyError(400, 'invalid_client_key', '网关 Key 只能使用可见的英文字母、数字和英文符号，不能包含空格、中文或换行。');
    }
    const next: StoredClientKeys = { version: 1, keys: [trimmed], updatedAt: new Date().toISOString() };
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(temp, this.file);
    } catch (error) {
      await fsp.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    this.stored = next;
    return [trimmed];
  }
}
