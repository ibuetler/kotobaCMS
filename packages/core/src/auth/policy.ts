import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../passwords.js';

export const USERNAME_RE = /^[a-z0-9](?:[a-z0-9_-]{1,30}[a-z0-9])$/;

/** Usernames nobody may register (impersonation of staff or the platform). */
export const RESERVED_USERNAMES = new Set([
  'admin',
  'administrator',
  'root',
  'superadmin',
  'sysadmin',
  'system',
  'support',
  'help',
  'security',
  'abuse',
  'postmaster',
  'hostmaster',
  'webmaster',
  'noreply',
  'no-reply',
  'info',
  'mail',
  'staff',
  'moderator',
  'kotoba',
  'kotobacms',
  'official',
  'owner',
  'api',
  'www',
  'app',
]);

export type UsernameProblem = 'invalid' | 'reserved';

export function checkUsername(username: string): UsernameProblem | null {
  const u = username.toLowerCase();
  if (!USERNAME_RE.test(u)) return 'invalid';
  if (RESERVED_USERNAMES.has(u)) return 'reserved';
  return null;
}

const EMAIL_RE =
  /^[^\s@"<>()[\]\\,;:]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && EMAIL_RE.test(email);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

// Long passwords that still show up at the top of breach lists. Short ones are
// already rejected by the minimum length.
const COMMON_PASSWORDS = new Set([
  'password1234',
  'password12345',
  'password123456',
  'passwordpassword',
  'qwertyuiopasdf',
  'qwertyuiop123',
  '123456789012',
  '1234567890123',
  '12345678910111213',
  'iloveyou1234',
  'administrator',
  'administrator1',
  'letmeinletmein',
  'welcome12345',
  'welcomewelcome',
  'changeme1234',
  'trustno1trustno1',
  'aaaaaaaaaaaa',
  'abcdefghijkl',
  'abc123abc123',
  'qwerty123456',
  '1q2w3e4r5t6y',
  '1qaz2wsx3edc',
  'zaq12wsxcde3',
  'passw0rd1234',
  'football1234',
  'baseball1234',
  'superman1234',
  'princess1234',
  'starwars1234',
  'sunshine1234',
  'monkey123456',
  'dragon123456',
  'master123456',
  'whatever1234',
  'correcthorsebatterystaple',
  'kotobacms123',
  'kotobacms1234',
]);

export type PasswordProblem = 'tooShort' | 'tooLong' | 'common' | 'personal' | 'mismatch';

/** Checks a new password against length, common-password and personal-data rules (AUTH-3). */
export function checkPasswordPolicy(
  password: string,
  context: { username?: string; email?: string; confirm?: string } = {},
): PasswordProblem | null {
  if ([...password].length < PASSWORD_MIN_LENGTH) return 'tooShort';
  if (password.length > PASSWORD_MAX_LENGTH) return 'tooLong';
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/.test(password)) return 'common';
  const personal = [context.username, context.email?.split('@')[0]]
    .filter((v): v is string => !!v && v.length >= 4)
    .map((v) => v.toLowerCase());
  if (personal.some((p) => lower.includes(p))) return 'personal';
  if (context.confirm !== undefined && context.confirm !== password) return 'mismatch';
  return null;
}
