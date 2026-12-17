import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
// Works from both src/ (tests) and dist/ (bundled): both sit directly in apps/app.
const repoRoot = path.resolve(here, '../../..');

export const migrationsFolder =
  process.env.MIGRATIONS_DIR ?? path.join(repoRoot, 'packages/core/drizzle');
export const editorDist = process.env.EDITOR_DIST ?? path.join(repoRoot, 'apps/editor/dist');
export const profilesDir = process.env.PROFILES_DIR ?? path.join(repoRoot, 'profiles');
export const presetsFile = process.env.PRESETS_FILE ?? path.join(repoRoot, 'presets/colors.json');
export const promptsDir = process.env.PROMPTS_DIR ?? path.join(repoRoot, 'prompts');
export const quickActionsDir =
  process.env.QUICK_ACTIONS_DIR ?? path.join(repoRoot, 'quick-actions');
export const legalDir = process.env.LEGAL_DIR ?? path.join(repoRoot, 'legal');
export const servicesFile =
  process.env.SERVICES_FILE ?? path.join(repoRoot, 'services/catalog.json');
