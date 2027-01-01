import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, posix, sep } from 'node:path';
import { err, ok } from 'forge-core';
import type { Runner } from 'forge-core/sandbox';
import type { StepResult } from '../pipeline.ts';
import { MAX_CODEMOD_LENGTH, parseCodemodJson, type CodemodEdit } from '../recipes/codemod.ts';
import { copyGitOptions } from './workspace.ts';

/** Largest file a literal edit reads. */
export const MAX_EDIT_FILE_BYTES = 1024 * 1024;
/** Most files one set of edits may change. */
export const MAX_EDIT_FILES = 50;

const GIT_TIMEOUT_MS = 60_000;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const shown = (path: string): string => JSON.stringify(path.length > 120 ? `${path.slice(0, 120)}…` : path);

/**
 * Checks that `file` (a path from a diagnostic) may be edited in the copy at `dir` and returns
 * it normalised, relative to `dir`. Refused: an absolute or Windows path, a `..` segment, a
 * path under `.git`, a path that leaves `dir` through a symbolic link, anything but a regular
 * file, and a file Git ignores and does not track (a diagnostic can name
 * `node_modules/@types/...`), because an edit there would not be in the step's diff.
 */
export async function checkEditTarget(runner: Runner, dir: string, file: string): Promise<StepResult<string>> {
  if (typeof file !== 'string' || file === '' || file.includes('\0') || file.includes('\\') || /^[A-Za-z]:/.test(file)) {
    return err(`refused path ${shown(String(file))}`);
  }
  if (posix.isAbsolute(file) || file.split('/').includes('..')) return err(`path ${shown(file)} is outside the repository`);
  const rel = posix.normalize(file).replace(/\/+$/, '');
  if (rel === '.' || rel === '' || rel.split('/')[0] === '.git') return err(`refused path ${shown(file)}`);
  let real: string;
  let root: string;
  try {
    const stat = await lstat(join(dir, rel));
    if (!stat.isFile()) return err(`${shown(rel)} is not a regular file`);
    [real, root] = await Promise.all([realpath(join(dir, rel)), realpath(dir)]);
  } catch (cause) {
    return err(`cannot read ${shown(rel)} (${(cause as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  if (!real.startsWith(root + sep)) return err(`path ${shown(rel)} is outside the repository`);
  // Tracked files and untracked files Git would add; an ignored, untracked file is not listed.
  const args = [...copyGitOptions(dir), '--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', rel];
  const run = await runner.run('git', args, { cwd: dir, timeoutMs: GIT_TIMEOUT_MS });
  if (!run.ok) return err(`git could not run (${run.error.code})`);
  if (run.value.exitCode !== 0 || run.value.timedOut) return err('git ls-files failed');
  if (!run.value.stdout.split('\0').includes(rel)) return err(`${shown(rel)} is ignored by Git and not tracked`);
  return ok(rel);
}

/**
 * Applies literal edits, in order, to each file and writes nothing unless every edit's `find`
 * occurs exactly once (overlapping occurrences count) in every file at that point. Files are
 * checked with {@link checkEditTarget}, must be UTF-8 text (a byte order mark is kept) of at
 * most {@link MAX_EDIT_FILE_BYTES}, and there may be at most {@link MAX_EDIT_FILES}.
 */
export async function applyLiteralEdits(
  runner: Runner,
  dir: string,
  files: readonly string[],
  edits: readonly CodemodEdit[],
): Promise<StepResult<void>> {
  const unique = [...new Set(files)];
  if (unique.length === 0) return err('no files to edit');
  // Before any Git call: each check below runs one `git ls-files`.
  if (unique.length > MAX_EDIT_FILES) return err(`more than ${MAX_EDIT_FILES} files to edit`);
  const paths: string[] = [];
  for (const file of unique) {
    const checked = await checkEditTarget(runner, dir, file);
    if (!checked.ok) return checked;
    if (!paths.includes(checked.value)) paths.push(checked.value);
  }
  const changed = new Map<string, string>();
  for (const path of paths) {
    const text = await readText(join(dir, path));
    if (!text.ok) return err(`${shown(path)}: ${text.error}`);
    let next = text.value;
    for (const [i, edit] of edits.entries()) {
      const at = next.indexOf(edit.find);
      const again = at === -1 ? -1 : next.indexOf(edit.find, at + 1);
      if (at === -1 || again !== -1) {
        return err(`edit ${i + 1}: anchor found ${at === -1 ? 'nowhere' : 'more than once'} in ${shown(path)}`);
      }
      next = next.slice(0, at) + edit.replace + next.slice(at + edit.find.length);
    }
    changed.set(path, next);
  }
  for (const [path, text] of changed) await writeFile(join(dir, path), text, 'utf8');
  return ok(undefined);
}

/**
 * Applies a `codemod` recipe: reads the codemod file at `codemodPath` (an absolute path in the
 * recipe library), validates it with `parseCodemodJson` and applies its edits with
 * {@link applyLiteralEdits} to `files`, the files named by the diagnostics the recipe matched.
 */
export async function applyCodemodRecipe(
  runner: Runner,
  dir: string,
  codemodPath: string,
  files: readonly string[],
): Promise<StepResult<void>> {
  let text: string;
  try {
    const buffer = await readFile(codemodPath);
    if (buffer.length > MAX_CODEMOD_LENGTH * 4) return err('codemod file too large');
    text = buffer.toString('utf8');
  } catch (cause) {
    return err(`cannot read the codemod file (${(cause as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  const spec = parseCodemodJson(text);
  if (!spec.ok) return err(`invalid codemod file: ${spec.error}`);
  return applyLiteralEdits(runner, dir, files, spec.value.edits);
}

async function readText(path: string): Promise<StepResult<string>> {
  let buffer: Buffer;
  try {
    buffer = await readFile(path);
  } catch (cause) {
    return err(`cannot read (${(cause as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  if (buffer.length > MAX_EDIT_FILE_BYTES) return err(`larger than ${MAX_EDIT_FILE_BYTES} bytes`);
  try {
    return ok(utf8.decode(buffer));
  } catch {
    return err('not UTF-8 text');
  }
}
