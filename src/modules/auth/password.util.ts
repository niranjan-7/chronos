import { randomBytes, scrypt as scryptCb } from 'crypto';
import { promisify } from 'util';

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export const MIN_PASSWORD_LENGTH = 12;

/** `scrypt$<salt hex>$<key hex>`; verified by AuthService (constant-time compare). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

/** URL-safe random password (~144 bits) for one-time bootstrap credentials. */
export function generatePassword(): string {
  return randomBytes(18).toString('base64url');
}
