import crypto from 'node:crypto';

const KEY_LEN = 64;

export const DEFAULT_ADMIN_ID = '11111111-1111-1111-1111-111111111111';
export const DEFAULT_ADMIN_EMAIL = 'dinusha@example.com';
export const DEFAULT_ADMIN_PASSWORD = process.env.ADMIN_INITIAL_PASSWORD || 'Admin@1234';

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, KEY_LEN).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt:')) {
    return false;
  }
  const parts = storedHash.split(':');
  if (parts.length !== 3) {
    return false;
  }
  const [, salt, expectedHex] = parts;
  try {
    const actual = crypto.scryptSync(password, salt, KEY_LEN);
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function isLegacyPlaceholderHash(storedHash: string | null | undefined): boolean {
  if (!storedHash) return true;
  return !storedHash.startsWith('scrypt:') && !storedHash.startsWith('$argon2');
}
