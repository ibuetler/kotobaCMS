/** Site hostname labels (REQUIREMENT.md §3.3). */
export const SITE_LABEL_RE = /^[a-z0-9]([a-z0-9-]{1,30}[a-z0-9])?$/;

export const RESERVED_LABELS = new Set([
  'www',
  'app',
  'api',
  'admin',
  'preview',
  'forms',
  'mail',
  'smtp',
  'imap',
  'pop',
  'ftp',
  'static',
  'assets',
  'cdn',
  'status',
  'help',
  'support',
  'docs',
  'blog',
  'kotoba',
  'kotobacms',
  'root',
  'superadmin',
  'test',
  'dev',
  'staging',
  'ns1',
  'ns2',
  'sites',
  'media',
  'auth',
  'login',
  'account',
]);

export type LabelProblem = 'invalid' | 'reserved';

export function checkSiteLabel(label: string): LabelProblem | null {
  // "--" is excluded so labels can never collide with generated helper hostnames.
  if (!SITE_LABEL_RE.test(label) || label.includes('--')) return 'invalid';
  if (RESERVED_LABELS.has(label)) return 'reserved';
  return null;
}

export function platformHostname(label: string, baseDomain: string): string {
  return `${label}.${baseDomain}`;
}
