import fs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { AdminAuth, AdminAuthError } from '../src/admin/auth.js';
import { makeTempDir } from './helpers.js';

describe('first-run administrator password storage', () => {
  it('persists only a salted scrypt hash, survives restart, rejects weak or duplicate setup and verifies the password', async () => {
    const tmp = await makeTempDir('gateway-admin-auth-');
    try {
      const auth = new AdminAuth(tmp);
      await auth.init();
      expect(auth.status('')).toEqual({ initialized: false, method: null, setupRequired: true });
      expect(await auth.verify('anything', '')).toBe(false);
      await expect(auth.setup('short', '')).rejects.toMatchObject({ name: 'AdminAuthError', statusCode: 400, code: 'weak_admin_password' });
      await expect(auth.setup('        ', '')).rejects.toMatchObject({ code: 'weak_admin_password' });

      const password = 'Pilot-Gateway-2026!';
      await auth.setup(`  ${password}  `, '');
      expect(auth.status('')).toEqual({ initialized: true, method: 'password', setupRequired: false });
      expect(await auth.verify(password, '')).toBe(true);
      expect(await auth.verify('Pilot-Gateway-2026?', '')).toBe(false);
      expect(await auth.verify(password, 'legacy-admin-key')).toBe(false);
      await expect(auth.setup('Another-Password-99!', '')).rejects.toMatchObject({ statusCode: 409, code: 'admin_already_initialized' });

      const persisted = await fs.readFile(auth.file, 'utf8');
      expect(persisted).not.toContain(password);
      const stored = JSON.parse(persisted);
      expect(stored).toMatchObject({ version: 1, algorithm: 'scrypt', keyLength: 64 });
      expect(Buffer.from(stored.salt, 'base64')).toHaveLength(16);
      expect(Buffer.from(stored.hash, 'base64')).toHaveLength(64);
      if (process.platform !== 'win32') expect((await fs.stat(auth.file)).mode & 0o777).toBe(0o600);

      // A new instance loads the hash from disk; the chosen password remains valid after restart.
      const restarted = new AdminAuth(tmp);
      await restarted.init();
      expect(restarted.status('')).toEqual({ initialized: true, method: 'password', setupRequired: false });
      expect(await restarted.verify(password, '')).toBe(true);
      expect(await restarted.verify('Another-Password-99!', '')).toBe(false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('keeps the legacy configured-key mode and refuses browser setup when an admin key is configured', async () => {
    const tmp = await makeTempDir('gateway-admin-key-');
    try {
      const auth = new AdminAuth(tmp);
      await auth.init();
      expect(auth.status('legacy-admin-key')).toEqual({ initialized: true, method: 'configured_key', setupRequired: false });
      expect(await auth.verify('legacy-admin-key', 'legacy-admin-key')).toBe(true);
      expect(await auth.verify('legacy-admin-key-wrong', 'legacy-admin-key')).toBe(false);
      await expect(auth.setup('Pilot-Gateway-2026!', 'legacy-admin-key')).rejects.toMatchObject({ statusCode: 409, code: 'admin_already_initialized' });
      await expect(fs.readFile(auth.file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('fails closed when the local credential file is corrupted instead of silently allowing a new password', async () => {
    const tmp = await makeTempDir('gateway-admin-auth-corrupt-');
    try {
      const auth = new AdminAuth(tmp);
      await fs.writeFile(auth.file, '{"version":1,"algorithm":"plaintext","password":"oops"}', 'utf8');
      await expect(auth.init()).rejects.toBeInstanceOf(AdminAuthError);
      await expect(auth.init()).rejects.toMatchObject({ code: 'admin_auth_corrupt' });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
