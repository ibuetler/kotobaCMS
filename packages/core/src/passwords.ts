import { hash, verify } from '@node-rs/argon2';

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@kotoba/shared';

export { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH };

// Argon2id with OWASP-recommended parameters (19 MiB, 2 iterations).
const options = { algorithm: 2 /* Argon2id */, memoryCost: 19456, timeCost: 2, parallelism: 1 };

export function hashPassword(password: string): Promise<string> {
  return hash(password, options);
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}
