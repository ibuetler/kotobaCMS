import { git, gitCommitAll, type GitAuthor } from './git.js';

/** One version of a site's draft (ED-7): one per AI run or manual action. */
export interface SiteVersion {
  commit: string;
  author: string;
  date: string;
  summary: string;
  kind: string | null;
  runId: string | null;
  files: { status: string; path: string }[];
}

export const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const MAX_DIFF_BYTES = 256 * 1024;
const SEP = '\x1e';
const FIELD = '\x1f';

/** First line of a prompt as a commit subject (≤ 72 chars, no control characters). */
export function commitSubject(text: string): string {
  const line = text
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (line.length > 72 ? `${line.slice(0, 71)}…` : line) || '(no message)';
}

/** Commit message with machine-readable trailers. */
export function commitMessage(subject: string, trailers: Record<string, string>): string {
  const lines = Object.entries(trailers).map(([k, v]) => `${k}: ${v.replace(/[\r\n]/g, ' ')}`);
  return `${commitSubject(subject)}\n\n${lines.join('\n')}`;
}

export async function listVersions(dir: string, limit = 50): Promise<SiteVersion[]> {
  const out = await git(dir, [
    'log',
    `--max-count=${limit}`,
    '--name-status',
    '--no-renames',
    `--format=${SEP}%H${FIELD}%an${FIELD}%aI${FIELD}%s${FIELD}%(trailers:key=Kotoba-Kind,valueonly,separator=)${FIELD}%(trailers:key=Kotoba-Run,valueonly,separator=)`,
  ]);
  return out
    .split(SEP)
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const [head, ...rest] = chunk.split('\n');
      const [commit, author, date, summary, kind, runId] = head!.split(FIELD);
      const files = rest
        .filter((l) => l.trim())
        .map((l) => {
          const [status, ...p] = l.split('\t');
          return { status: status!, path: p.join('\t') };
        });
      return {
        commit: commit!,
        author: author!,
        date: date!,
        summary: summary!,
        kind: kind?.trim() || null,
        runId: runId?.trim() || null,
        files,
      };
    });
}

/** Is `commit` a commit of this repository's draft history? */
export async function isKnownCommit(dir: string, commit: string): Promise<boolean> {
  if (!COMMIT_RE.test(commit)) return false;
  try {
    await git(dir, ['merge-base', '--is-ancestor', commit, 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

/** Patch of one version, cut off at a size limit. */
export async function versionDiff(
  dir: string,
  commit: string,
): Promise<{ diff: string; truncated: boolean } | null> {
  if (!(await isKnownCommit(dir, commit))) return null;
  const out = await git(dir, [
    'show',
    '--format=',
    '--stat',
    '--patch',
    '--no-color',
    '--no-ext-diff',
    commit,
  ]);
  const truncated = out.length > MAX_DIFF_BYTES;
  return { diff: truncated ? out.slice(0, MAX_DIFF_BYTES) : out, truncated };
}

export async function headCommit(dir: string): Promise<string> {
  return (await git(dir, ['rev-parse', 'HEAD'])).trim();
}

export async function hasChanges(dir: string): Promise<boolean> {
  return (await git(dir, ['status', '--porcelain', '--untracked-files=all'])).trim() !== '';
}

/** Throws away uncommitted changes (an aborted or failed AI run, AI-7). */
export async function discardChanges(dir: string): Promise<void> {
  await git(dir, ['reset', '--quiet', '--hard', 'HEAD']);
  await git(dir, ['clean', '--quiet', '-d', '--force']);
}

/**
 * Makes the working tree equal to `commit` and records that as a new version
 * (history is never rewritten). Returns null when nothing changed.
 */
export async function restoreVersion(
  dir: string,
  commit: string,
  message: string,
  author: GitAuthor,
): Promise<string | null> {
  if (!(await isKnownCommit(dir, commit))) throw new Error('unknown version');
  await discardChanges(dir);
  await git(dir, ['read-tree', '--reset', '-u', commit]);
  if (!(await hasChanges(dir))) return null;
  return gitCommitAll(dir, message, author);
}

/** Restores the version before HEAD as a new version; null when HEAD is the first version. */
export async function undoLast(dir: string, author: GitAuthor): Promise<string | null> {
  const [head] = await listVersions(dir, 1);
  let parent: string;
  try {
    parent = (await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD~1'])).trim();
  } catch {
    return null;
  }
  return restoreVersion(
    dir,
    parent,
    commitMessage(`Undo: ${head?.summary ?? ''}`, { 'Kotoba-Kind': 'undo' }),
    author,
  );
}
