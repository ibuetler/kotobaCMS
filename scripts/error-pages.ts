// Writes the static error pages served by the `errors` container behind Traefik
// (deploy/errors/html). Run after changing packages/shared/src/error-page.ts:
//   scripts/pnpm exec tsx scripts/error-pages.ts
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { staticErrorPages } from '../packages/shared/src/error-page.js';

const dir = path.join(import.meta.dirname, '..', 'deploy', 'errors', 'html');
await mkdir(dir, { recursive: true });
for (const [name, content] of Object.entries(staticErrorPages())) {
  await writeFile(path.join(dir, name), content);
}
console.log(`wrote ${Object.keys(staticErrorPages()).length} pages to ${dir}`);
