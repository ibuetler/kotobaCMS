import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
// src/ (tests) and dist/ (bundled) both sit directly in apps/worker.
const repoRoot = path.resolve(here, '../../..');

export const promptsDir = process.env.PROMPTS_DIR ?? path.join(repoRoot, 'prompts');
