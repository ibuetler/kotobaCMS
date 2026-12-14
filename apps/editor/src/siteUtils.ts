// Pure helpers for the site wizard and editor (unit-tested without a DOM).

/** "Café Müller & Co." → "cafe-muller-co" (a suggestion; the server has the final say). */
export function suggestLabel(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
}

/** Joins the preview base URL (ending in "/") and a site path like "/posts/a.html". */
export function previewSrc(base: string, path: string): string {
  return base + path.replace(/^\/+/, '');
}

/** Normalizes what the user typed in the page field to a site path. */
export function normalizePath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return '/';
  return '/' + trimmed.replace(/^\/+/, '');
}
