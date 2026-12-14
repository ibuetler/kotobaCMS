/** Only same-app relative paths are accepted as post-login redirect targets (no open redirect). */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/';
  return /^\/[\w\-/?=&.%]*$/.test(next) ? next : '/';
}
