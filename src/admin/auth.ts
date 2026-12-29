import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const ADMIN_PASSWORD_MIN_LENGTH = 8;
export const ADMIN_PASSWORD_MAX_LENGTH = 256;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_OPTIONS: crypto.ScryptOptions = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export class AdminAuthError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'AdminAuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface StoredCredential {
  version: 1;
  algorithm: 'scrypt';
  salt: string;
  hash: string;
  keyLength: number;
  createdAt: string;
}

export interface AdminAuthState {
  initialized: boolean;
  method: 'password' | 'configured_key' | null;
  setupRequired: boolean;
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function derive(password: string, salt: Buffer, keyLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyLength, SCRYPT_OPTIONS, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(Buffer.from(derivedKey));
    });
  });
}

function validStoredCredential(value: unknown): value is StoredCredential {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  const structurallyValid = entry.version === 1
    && entry.algorithm === 'scrypt'
    && typeof entry.salt === 'string'
    && typeof entry.hash === 'string'
    && entry.keyLength === SCRYPT_KEY_LENGTH
    && typeof entry.createdAt === 'string';
  if (!structurallyValid) return false;
  const saltText = entry.salt as string;
  const hashText = entry.hash as string;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(saltText) || !/^[A-Za-z0-9+/]+={0,2}$/.test(hashText)) return false;
  return Buffer.from(saltText, 'base64').length === 16 && Buffer.from(hashText, 'base64').length === SCRYPT_KEY_LENGTH;
}

/**
 * Admin authentication supports two modes:
 *  - fixed configured key (legacy / advanced env admin_key), or
 *  - a password chosen in the browser on first use, persisted only as a salted
 *    scrypt hash in the gateway data directory.
 */
export class AdminAuth {
  readonly file: string;
  private stored: StoredCredential | null = null;
  private initialized = false;
  private setupInProgress = false;

  constructor(dataDir: string) {
    this.file = path.join(path.resolve(dataDir), 'admin-auth.json');
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    try {
      const raw = await fsp.readFile(this.file, 'utf8');
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      if (!validStoredCredential(parsed)) {
        throw new AdminAuthError(500, 'admin_auth_corrupt', '管理员认证文件损坏或格式不受支持。请恢复备份；如已忘记密码，可停止网关后删除 data/admin-auth.json 再重新设置。');
      }
      this.stored = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      this.stored = null;
    }
    this.initialized = true;
  }

  status(configuredKey: string): AdminAuthState {
    if (configuredKey) return { initialized: true, method: 'configured_key', setupRequired: false };
    if (this.stored) return { initialized: true, method: 'password', setupRequired: false };
    return { initialized: false, method: null, setupRequired: true };
  }

  async verify(candidate: string, configuredKey: string): Promise<boolean> {
    if (!candidate) return false;
    if (configuredKey) return constantTimeEqual(candidate, configuredKey);
    if (!this.initialized) await this.init();
    if (!this.stored) return false;
    try {
      const salt = Buffer.from(this.stored.salt, 'base64');
      const expected = Buffer.from(this.stored.hash, 'base64');
      const actual = await derive(candidate, salt, this.stored.keyLength);
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }

  async setup(password: string, configuredKey: string): Promise<void> {
    if (configuredKey || this.stored) {
      throw new AdminAuthError(409, 'admin_already_initialized', '管理员密码已经设置，请直接登录。');
    }
    if (this.setupInProgress) {
      throw new AdminAuthError(409, 'admin_setup_in_progress', '管理员密码正在设置，请稍后重试。');
    }
    const normalized = typeof password === 'string' ? password.trim() : '';
    if (normalized.length < ADMIN_PASSWORD_MIN_LENGTH) {
      throw new AdminAuthError(400, 'weak_admin_password', `管理员密码至少需要 ${ADMIN_PASSWORD_MIN_LENGTH} 位。`);
    }
    if (normalized.length > ADMIN_PASSWORD_MAX_LENGTH) {
      throw new AdminAuthError(400, 'admin_password_too_long', `管理员密码不能超过 ${ADMIN_PASSWORD_MAX_LENGTH} 位。`);
    }
    this.setupInProgress = true;
    try {
      if (!this.initialized) await this.init();
      if (this.stored) throw new AdminAuthError(409, 'admin_already_initialized', '管理员密码已经设置，请直接登录。');
      const salt = crypto.randomBytes(16);
      const hash = await derive(normalized, salt, SCRYPT_KEY_LENGTH);
      const credential: StoredCredential = {
        version: 1,
        algorithm: 'scrypt',
        salt: salt.toString('base64'),
        hash: hash.toString('base64'),
        keyLength: SCRYPT_KEY_LENGTH,
        createdAt: new Date().toISOString(),
      };
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        await fsp.writeFile(temp, `${JSON.stringify(credential, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        await fsp.rename(temp, this.file);
      } catch (error) {
        await fsp.rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
      this.stored = credential;
    } finally {
      this.setupInProgress = false;
    }
  }
}
