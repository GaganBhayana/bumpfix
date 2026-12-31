import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sandbox } from 'forge-core';
import type { FixInput } from '../pipeline.ts';
import { validateRecipe } from '../recipes/recipe.ts';
import { runFixLadder } from './ladder.ts';
import { createCopyWorkspace } from './workspace.ts';

const hasGit = ((): boolean => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

async function makeRepo(root: string): Promise<string> {
  const repo = join(root, 'checkout');
  const files: Record<string, string> = {
    '.gitignore': 'node_modules/\n',
    'src/a.ts': "export const a = 'old';\n",
    'src/gone.ts': 'export {};\n',
    'test/a.test.ts': "test('a', () => {});\n",
    'node_modules/dep/index.js': 'module.exports = 1;\n',
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  await symlink('a.ts', join(repo, 'src/link.ts'));
  const git = (...args: string[]): void => void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgSign=false', ...args], { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  await writeFile(join(repo, 'notes.txt'), 'untracked before the copy\n');
  return repo;
}

test('copies a checkout and diffs only what changed in the copy', { skip: !hasGit && 'git not installed' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-ws-test-'));
  try {
    const repo = await makeRepo(root);
    const workspace = createCopyWorkspace({ repoDir: repo, runner: sandbox.createLocalRunner(), tmpRoot: root });
    const copy = await workspace.copy();
    assert.ok(copy.ok, copy.ok ? '' : copy.error);
    const { dir } = copy.value;
    assert.notEqual(dir, repo);
    assert.equal(await readFile(join(dir, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n');
    assert.equal((await lstat(join(dir, 'src/link.ts'))).isSymbolicLink(), true, 'links are copied as links');

    const empty = await copy.value.diff();
    assert.deepEqual(empty, { ok: true, value: '' });

    await writeFile(join(dir, 'src/a.ts'), "export const a = 'new';\n");
    await writeFile(join(dir, 'src/b.ts'), 'export const b = 1;\n');
    await unlink(join(dir, 'src/gone.ts'));
    await writeFile(join(dir, 'node_modules/dep/index.js'), 'module.exports = 2;\n');
    const changed = await copy.value.diff();
    assert.ok(changed.ok, changed.ok ? '' : changed.error);
    assert.match(changed.value, /^diff --git a\/src\/a\.ts b\/src\/a\.ts$/m);
    assert.match(changed.value, /^\+export const a = 'new';$/m);
    assert.match(changed.value, /^\+\+\+ b\/src\/b\.ts$/m);
    assert.match(changed.value, /^deleted file mode/m);
    assert.doesNotMatch(changed.value, /node_modules|notes\.txt/);

    assert.equal(await readFile(join(repo, 'src/a.ts'), 'utf8'), "export const a = 'old';\n", 'the checkout is untouched');
    await copy.value.dispose();
    assert.equal(existsSync(dirname(dir)), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a directory that is not a Git checkout is an error, and nothing is left behind', { skip: !hasGit && 'git not installed' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-ws-test-'));
  try {
    const plain = join(root, 'plain');
    await mkdir(plain);
    const tmpRoot = join(root, 'tmp');
    await mkdir(tmpRoot);
    const workspace = createCopyWorkspace({ repoDir: plain, runner: sandbox.createLocalRunner(), tmpRoot });
    const copy = await workspace.copy();
    assert.equal(copy.ok, false);
    const missing = await createCopyWorkspace({ repoDir: join(root, 'missing'), runner: sandbox.createLocalRunner(), tmpRoot }).copy();
    assert.deepEqual(missing, { ok: false, error: 'copy failed (ENOENT)' });
    assert.deepEqual(execFileSync('ls', ['-A', tmpRoot]).toString(), '');
    assert.throws(() => createCopyWorkspace({ repoDir: 'relative', runner: sandbox.createLocalRunner() }), RangeError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the ladder applies a real patch recipe in a copy and verifies it with real commands', { skip: !hasGit && 'git not installed' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-ws-test-'));
  try {
    const repo = await makeRepo(root);
    const library = join(root, 'library');
    await mkdir(library);
    const patch = ['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', "-export const a = 'old';", "+export const a = 'new';", ''].join('\n');
    await writeFile(join(library, 'fix.patch'), patch);
    const recipe = validateRecipe({
      id: 'dep-old-to-new',
      title: 'dep 2: a is new',
      package: 'dep',
      from: '1.x',
      to: '2.x',
      symptoms: [{ pattern: "Type '\"old\"' is not assignable" }],
      fix: { kind: 'patch', ref: 'fix.patch' },
      evidence: [],
      docs: [],
    });
    assert.ok(recipe.ok);
    const input: FixInput<null> = {
      pr: { facts: { authorLogin: 'renovate[bot]', title: 'Update dep to v2', changedFiles: ['package.json'] }, ci: 'failing', bumps: [{ name: 'dep', from: '1.0.0', to: '2.0.0', kind: 'major' }] },
      diagnostics: [{ tool: 'tsc', code: 'TS2322', message: "Type '\"old\"' is not assignable to type '\"new\"'.", file: 'src/a.ts', line: 1 }],
      context: null,
    };
    const check = "process.exit(require('fs').readFileSync('src/a.ts', 'utf8').includes('new') ? 0 : 1)";
    const result = await runFixLadder(input, {
      runner: sandbox.createLocalRunner(),
      workspace: createCopyWorkspace({ repoDir: repo, runner: sandbox.createLocalRunner(), tmpRoot: root }),
      recipes: [recipe.value],
      recipeLibrary: library,
      checks: [{ name: 'check', command: process.execPath, args: ['-e', check] }],
    });
    assert.ok(result.ok, result.ok ? '' : result.error);
    assert.deepEqual(result.value.steps, [{ kind: 'recipe', name: 'dep-old-to-new', outcome: 'applied' }]);
    assert.match(result.value.diff ?? '', /^\+export const a = 'new';$/m);
    assert.equal(await readFile(join(repo, 'src/a.ts'), 'utf8'), "export const a = 'old';\n");
    assert.deepEqual(execFileSync('ls', ['-A', root]).toString().split('\n').filter(Boolean).sort(), ['checkout', 'library']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function recipeFor(ref: string) {
  const recipe = validateRecipe({
    id: 'dep-fix',
    title: 'dep 2 fix',
    package: 'dep',
    from: '1.x',
    to: '2.x',
    symptoms: [{ pattern: "Type '\"old\"' is not assignable" }],
    fix: { kind: 'patch', ref },
    evidence: [],
    docs: [],
  });
  assert.ok(recipe.ok);
  return recipe.value;
}

const depInput: FixInput<null> = {
  pr: { facts: { authorLogin: 'renovate[bot]', title: 'Update dep to v2', changedFiles: ['package.json'] }, ci: 'failing', bumps: [{ name: 'dep', from: '1.0.0', to: '2.0.0', kind: 'major' }] },
  diagnostics: [{ tool: 'tsc', code: 'TS2322', message: "Type '\"old\"' is not assignable to type '\"new\"'.", file: 'src/a.ts', line: 1 }],
  context: null,
};

test('a patch cannot hide an edit in an ignored file from the diff', { skip: !hasGit && 'git not installed' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-ws-test-'));
  try {
    const repo = await makeRepo(root);
    const library = join(root, 'library');
    await mkdir(library);
    const tracked = ['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', "-export const a = 'old';", "+export const a = 'new';"];
    const ignored = ['--- a/node_modules/dep/index.js', '+++ b/node_modules/dep/index.js', '@@ -1 +1 @@', '-module.exports = 1;', '+module.exports = 2;'];
    const created = ['--- /dev/null', '+++ b/node_modules/dep/extra.js', '@@ -0,0 +1 @@', '+module.exports = 3;'];
    await writeFile(join(library, 'edit.patch'), [...tracked, ...ignored, ''].join('\n'));
    await writeFile(join(library, 'create.patch'), [...tracked, ...created, ''].join('\n'));
    // Passes only when the ignored file was changed, as a fix that leans on it would.
    const check = "process.exit(require('fs').readFileSync('node_modules/dep/index.js', 'utf8').includes('2') ? 0 : 1)";
    const run = (ref: string, checkSource: string) =>
      runFixLadder(depInput, {
        runner: sandbox.createLocalRunner(),
        workspace: createCopyWorkspace({ repoDir: repo, runner: sandbox.createLocalRunner(), tmpRoot: root }),
        recipes: [recipeFor(ref)],
        recipeLibrary: library,
        checks: [{ name: 'check', command: process.execPath, args: ['-e', checkSource] }],
      });
    const edit = await run('edit.patch', check);
    assert.ok(edit.ok, edit.ok ? '' : edit.error);
    assert.deepEqual(edit.value.steps, [{ kind: 'recipe', name: 'dep-fix', detail: 'did not apply: patch did not apply', outcome: 'failed' }]);
    assert.equal(edit.value.diff, null);

    const create = await run('create.patch', 'process.exit(0)');
    assert.ok(create.ok, create.ok ? '' : create.error);
    assert.equal(create.value.steps[0]?.outcome, 'applied');
    assert.match(create.value.diff ?? '', /^\+\+\+ b\/node_modules\/dep\/extra\.js$/m, 'a file created under an ignored path is in the diff');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a worktree checkout is refused and its index is left alone', { skip: !hasGit && 'git not installed' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-ws-test-'));
  try {
    const repo = await makeRepo(root);
    const tree = join(root, 'tree');
    execFileSync('git', ['worktree', 'add', '-q', tree], { cwd: repo, stdio: 'ignore' });
    const tmpRoot = join(root, 'tmp');
    await mkdir(tmpRoot);
    const copy = await createCopyWorkspace({ repoDir: tree, runner: sandbox.createLocalRunner(), tmpRoot }).copy();
    assert.equal(copy.ok, false);
    assert.match(copy.ok ? '' : copy.error, /no \.git directory of its own/);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: tree }).toString(), '', 'the worktree index is untouched');
    assert.deepEqual(execFileSync('ls', ['-A', tmpRoot]).toString(), '');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('core.worktree in the copied config cannot point Git at the original checkout', { skip: !hasGit && 'git not installed' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-ws-test-'));
  try {
    const repo = await makeRepo(root);
    execFileSync('git', ['config', 'core.worktree', repo], { cwd: repo });
    const copy = await createCopyWorkspace({ repoDir: repo, runner: sandbox.createLocalRunner(), tmpRoot: root }).copy();
    assert.ok(copy.ok, copy.ok ? '' : copy.error);
    await writeFile(join(copy.value.dir, 'src/a.ts'), "export const a = 'new';\n");
    const changed = await copy.value.diff();
    assert.ok(changed.ok, changed.ok ? '' : changed.error);
    assert.match(changed.value, /^\+export const a = 'new';$/m, 'the diff is of the copy');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo }).toString(), '?? notes.txt\n', 'the original index is untouched');
    await copy.value.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dispose removes read-only directories the checks left behind', { skip: !hasGit && 'git not installed' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-ws-test-'));
  try {
    const repo = await makeRepo(root);
    const copy = await createCopyWorkspace({ repoDir: repo, runner: sandbox.createLocalRunner(), tmpRoot: root }).copy();
    assert.ok(copy.ok, copy.ok ? '' : copy.error);
    const locked = join(copy.value.dir, 'fixtures/locked');
    await mkdir(join(locked, 'inner'), { recursive: true });
    await writeFile(join(locked, 'inner/file.txt'), 'x');
    await chmod(join(locked, 'inner'), 0o500);
    await chmod(locked, 0o500);
    await copy.value.dispose();
    assert.equal(existsSync(dirname(copy.value.dir)), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
