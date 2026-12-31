import { chmod, cp, lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { err, ok } from 'forge-core';
import type { Runner } from 'forge-core/sandbox';
import type { StepResult } from '../pipeline.ts';
import { MAX_DIFF_LENGTH } from '../verify/diff.ts';
import type { ScratchCopy, Workspace } from './ladder.ts';

/** Options for {@link createCopyWorkspace}. */
export interface CopyWorkspaceOptions {
  /** Absolute path of the Git checkout to copy. */
  readonly repoDir: string;
  readonly runner: Runner;
  /** Where copies are made. Default the OS temporary directory. */
  readonly tmpRoot?: string;
}

const GIT_TIMEOUT_MS = 120_000;
// Settings that would make Git run programs or change the diff's shape are turned off: the
// checkout's own config is not trusted to be harmless.
const GIT_SAFE = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.quotePath=false',
  '-c', 'diff.noprefix=false',
];

/**
 * Git options that pin the repository to the copy at `dir`: its own `.git` directory and work
 * tree, whatever a `.git` file or `core.worktree` in the copied config points at.
 */
export function copyGitOptions(dir: string): string[] {
  return [`--git-dir=${join(dir, '.git')}`, `--work-tree=${dir}`, ...GIT_SAFE];
}

/**
 * A {@link Workspace} that copies a Git checkout (working tree and `.git`, symlinks kept as
 * links) into a new temporary directory, stages everything as the baseline tree, and diffs the
 * copy against that tree with Git plumbing through the runner (argument arrays, no shell,
 * renames detected, ignored files left out). Git is always pointed at the copy's own `.git`
 * directory, so a checkout whose `.git` is a file (a `git worktree` or submodule) is refused
 * instead of sharing the original's index. `dispose` deletes the directory, making read-only
 * directories that the checks left behind writable first.
 */
export function createCopyWorkspace(options: CopyWorkspaceOptions): Workspace {
  if (!isAbsolute(options.repoDir)) throw new RangeError('repoDir must be an absolute path');
  const git = async (cwd: string, args: readonly string[], maxOutputBytes?: number): Promise<StepResult<string>> => {
    const run = await options.runner.run('git', [...copyGitOptions(cwd), ...args], {
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
      ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
    });
    if (!run.ok) return err(`git could not run (${run.error.code})`);
    if (run.value.exitCode !== 0 || run.value.timedOut) return err(`git ${args[0]} failed`);
    if (run.value.truncated) return err(`git ${args[0]} output over the cap`);
    return ok(run.value.stdout);
  };
  return {
    async copy() {
      let root: string;
      try {
        root = await mkdtemp(join(options.tmpRoot ?? tmpdir(), 'bumpfix-'));
      } catch (cause) {
        return err(`no temporary directory (${(cause as NodeJS.ErrnoException).code ?? 'error'})`);
      }
      const dispose = (): Promise<void> => removeTree(root);
      const dir = join(root, 'repo');
      try {
        await cp(options.repoDir, dir, { recursive: true, verbatimSymlinks: true });
      } catch (cause) {
        await dispose();
        return err(`copy failed (${(cause as NodeJS.ErrnoException).code ?? 'error'})`);
      }
      if (!(await isDirectory(join(dir, '.git')))) {
        await dispose();
        return err('the checkout has no .git directory of its own (a worktree or submodule checkout is not supported)');
      }
      const staged = await git(dir, ['add', '-A']);
      const tree = staged.ok ? await git(dir, ['write-tree']) : staged;
      if (!tree.ok) {
        await dispose();
        return tree;
      }
      const baseline = tree.value.trim();
      const scratch: ScratchCopy = {
        dir,
        async diff() {
          const added = await git(dir, ['add', '-A']);
          if (!added.ok) return added;
          return git(
            dir,
            ['diff-index', '--cached', '-p', '-M', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', baseline],
            MAX_DIFF_LENGTH,
          );
        },
        dispose,
      };
      return ok(scratch);
    },
  };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Deletes a copy. The checks run the repository's own code, which may leave directories
 * without write permission (tests of permission errors do), and then `rm` fails for a
 * non-root user; so on failure every directory is made writable and `rm` is tried again.
 */
async function removeTree(root: string): Promise<void> {
  try {
    await rm(root, { recursive: true, force: true });
    return;
  } catch {
    await makeDirectoriesWritable(root);
  }
  await rm(root, { recursive: true, force: true });
}

async function makeDirectoriesWritable(dir: string): Promise<void> {
  try {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await makeDirectoriesWritable(join(dir, entry.name));
    }
  } catch {
    // A directory that cannot be listed or changed is left for the second rm to report.
  }
}
