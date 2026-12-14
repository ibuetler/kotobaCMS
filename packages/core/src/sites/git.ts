import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Runs git with a locked-down environment: no system/global config, no hooks,
 * no prompts. Repositories are data written by users' AI sessions, never trusted.
 */
export async function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  const { stdout } = await run(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      `safe.directory=${cwd}`,
      ...args,
    ],
    {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: '/tmp',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        ...env,
      },
    },
  );
  return stdout;
}

export interface GitAuthor {
  name: string;
  email: string;
}

export async function gitInit(dir: string) {
  await git(dir, ['init', '--quiet', '--initial-branch=draft']);
}

/** Stages everything and commits; returns the new commit hash. */
export async function gitCommitAll(
  dir: string,
  message: string,
  author: GitAuthor,
): Promise<string> {
  await git(dir, ['add', '--all']);
  await git(dir, ['commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', message], {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: 'kotobaCMS',
    GIT_COMMITTER_EMAIL: 'kotobacms@localhost',
  });
  return (await git(dir, ['rev-parse', 'HEAD'])).trim();
}
