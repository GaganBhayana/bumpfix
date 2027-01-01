import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sandbox } from 'forge-core';
import type { Runner } from 'forge-core/sandbox';
import type { FixInput } from '../pipeline.ts';
import { validateRecipe } from '../recipes/recipe.ts';
import { applyCodemodRecipe, applyLiteralEdits, checkEditTarget, MAX_EDIT_FILE_BYTES, MAX_EDIT_FILES } from './edits.ts';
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
const skip = !hasGit && 'git not installed';
const runner = sandbox.createLocalRunner();

const FILES: Record<string, string> = {
  '.gitignore': 'node_modules/\nbuild/\n',
  'src/a.ts': "import { v4 } from 'dep/v4';\nexport const id = v4();\n",
  'src/b.ts': "import { v4 } from 'dep/v4';\nimport { v4 as again } from 'dep/v4';\n",
  'src/c.ts': 'export const nothing = 1;\n',
  'node_modules/@types/dep/index.d.ts': "declare module 'dep/v4';\n",
  'build/forced.ts': "import { v4 } from 'dep/v4';\n",
};

/** A Git repository like a scratch copy: everything staged, `build/forced.ts` force-added. */
async function withRepo(run: (dir: string, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-edits-test-'));
  try {
    const dir = join(root, 'repo');
    for (const [path, text] of Object.entries(FILES)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    }
    await writeFile(join(root, 'outside.ts'), "import { v4 } from 'dep/v4';\n");
    await symlink('../../outside.ts', join(dir, 'src/escape.ts'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['add', '-f', 'build/forced.ts'], { cwd: dir });
    await run(dir, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const anchor = { find: "from 'dep/v4'", replace: "from 'dep'" };
const read = (dir: string, path: string): Promise<string> => readFile(join(dir, path), 'utf8');

test('applies a literal edit to each file named, exactly once', { skip }, async () => {
  await withRepo(async (dir) => {
    const result = await applyLiteralEdits(runner, dir, ['src/a.ts', './src/a.ts', 'build/forced.ts'], [anchor]);
    assert.deepEqual(result, { ok: true, value: undefined });
    assert.equal(await read(dir, 'src/a.ts'), "import { v4 } from 'dep';\nexport const id = v4();\n");
    assert.equal(await read(dir, 'build/forced.ts'), "import { v4 } from 'dep';\n", 'an ignored file that Git tracks may be edited');
    assert.equal(await read(dir, 'src/c.ts'), FILES['src/c.ts'], 'a file not named is left alone');
  });
});

test('an anchor found twice or nowhere is refused and no file is written', { skip }, async () => {
  await withRepo(async (dir) => {
    const twice = await applyLiteralEdits(runner, dir, ['src/a.ts', 'src/b.ts'], [anchor]);
    assert.deepEqual(twice, { ok: false, error: 'edit 1: anchor found more than once in "src/b.ts"' });
    const nowhere = await applyLiteralEdits(runner, dir, ['src/a.ts', 'src/c.ts'], [anchor]);
    assert.deepEqual(nowhere, { ok: false, error: 'edit 1: anchor found nowhere in "src/c.ts"' });
    // A later edit that no longer finds its anchor after an earlier edit also writes nothing.
    const later = await applyLiteralEdits(runner, dir, ['src/a.ts'], [anchor, { find: "from 'dep/v4'", replace: 'x' }]);
    assert.deepEqual(later, { ok: false, error: 'edit 2: anchor found nowhere in "src/a.ts"' });
    // Overlapping occurrences count as two.
    await writeFile(join(dir, 'src/c.ts'), 'aaaaaaaaa\n');
    const overlap = await applyLiteralEdits(runner, dir, ['src/c.ts'], [{ find: 'aaaaaaaa', replace: 'b' }]);
    assert.equal(overlap.ok, false);
    for (const path of ['src/a.ts', 'src/b.ts']) assert.equal(await read(dir, path), FILES[path]);
  });
});

test('paths outside the repository, under .git, ignored or not regular files are refused', { skip }, async () => {
  await withRepo(async (dir, root) => {
    const refused: Record<string, RegExp> = {
      '../outside.ts': /outside the repository/,
      'src/../../outside.ts': /outside the repository/,
      [join(root, 'outside.ts')]: /outside the repository/,
      'src/escape.ts': /is not a regular file/,
      'C:\\repo\\src\\a.ts': /refused path/,
      'src\\a.ts': /refused path/,
      '.git/config': /refused path/,
      '.': /refused path/,
      'src': /is not a regular file/,
      'src/missing.ts': /cannot read "src\/missing.ts" \(ENOENT\)/,
      'node_modules/@types/dep/index.d.ts': /is ignored by Git and not tracked/,
    };
    for (const [path, message] of Object.entries(refused)) {
      const result = await checkEditTarget(runner, dir, path);
      assert.ok(!result.ok, path);
      assert.match(result.error, message, path);
    }
    const viaLinkedDir = join(dir, 'linked');
    await symlink(root, viaLinkedDir);
    const linked = await checkEditTarget(runner, dir, 'linked/outside.ts');
    assert.deepEqual(linked, { ok: false, error: 'path "linked/outside.ts" is outside the repository' });
    const edit = await applyLiteralEdits(runner, dir, ['src/a.ts', 'node_modules/@types/dep/index.d.ts'], [anchor]);
    assert.equal(edit.ok, false);
    assert.equal(await read(dir, 'src/a.ts'), FILES['src/a.ts']);
    assert.equal(await read(root, 'outside.ts'), "import { v4 } from 'dep/v4';\n");
  });
});

test('a path with pathspec characters is matched literally', { skip }, async () => {
  await withRepo(async (dir) => {
    await writeFile(join(dir, 'src/[a].ts'), "import { v4 } from 'dep/v4';\n");
    assert.deepEqual(await checkEditTarget(runner, dir, 'src/[a].ts'), { ok: true, value: 'src/[a].ts' });
    const star = await checkEditTarget(runner, dir, 'node_modules/@types/dep/*.ts');
    assert.equal(star.ok, false);
  });
});

test('replace text is inserted as written, a byte order mark is kept, non-UTF-8 and huge files are refused', { skip }, async () => {
  await withRepo(async (dir) => {
    await writeFile(join(dir, 'src/c.ts'), "\uFEFFconst x = 'dep/v4';\n");
    const dollar = await applyLiteralEdits(runner, dir, ['src/c.ts'], [{ find: "'dep/v4'", replace: "'$&$1'" }]);
    assert.ok(dollar.ok);
    assert.equal(await read(dir, 'src/c.ts'), "\uFEFFconst x = '$&$1';\n");
    await writeFile(join(dir, 'src/c.ts'), Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0xff, 0x0a]));
    assert.deepEqual(await applyLiteralEdits(runner, dir, ['src/c.ts'], [{ find: 'const\uFFFD', replace: 'x' }]), {
      ok: false,
      error: '"src/c.ts": not UTF-8 text',
    });
    await writeFile(join(dir, 'src/c.ts'), 'x'.repeat(MAX_EDIT_FILE_BYTES + 1));
    const huge = await applyLiteralEdits(runner, dir, ['src/c.ts'], [{ find: 'xxxxxxxx', replace: 'y' }]);
    assert.equal(huge.ok, false);
    assert.deepEqual(await applyLiteralEdits(runner, dir, [], [anchor]), { ok: false, error: 'no files to edit' });
  });
});

test('more than MAX_EDIT_FILES files are refused before Git runs; a repeated path counts once', { skip }, async () => {
  let gitCalls = 0;
  const counting: Runner = {
    run: (command, args, options) => {
      if (command === 'git') gitCalls++;
      return runner.run(command, args, options);
    },
  };
  const many = Array.from({ length: MAX_EDIT_FILES + 1 }, (_, i) => `src/f${i}.ts`);
  assert.deepEqual(await applyLiteralEdits(counting, '/nonexistent', many, [anchor]), { ok: false, error: `more than ${MAX_EDIT_FILES} files to edit` });
  assert.equal(gitCalls, 0);
  await withRepo(async (dir) => {
    const repeated = Array.from({ length: MAX_EDIT_FILES + 5 }, () => 'src/a.ts');
    assert.ok((await applyLiteralEdits(counting, dir, repeated, [anchor])).ok);
    assert.equal(gitCalls, 1);
    assert.equal(await read(dir, 'src/a.ts'), "import { v4 } from 'dep';\nexport const id = v4();\n");
  });
});

test('a codemod file is read from the library and validated before any edit', { skip }, async () => {
  await withRepo(async (dir, root) => {
    const good = join(root, 'good.json');
    await writeFile(good, JSON.stringify({ edits: [anchor] }));
    const bad = join(root, 'bad.json');
    await writeFile(bad, JSON.stringify({ edits: [{ find: 'short', replace: '' }], run: 'rm -rf /' }));
    const invalid = await applyCodemodRecipe(runner, dir, bad, ['src/a.ts']);
    assert.ok(!invalid.ok);
    assert.match(invalid.error, /^invalid codemod file: "run": unknown field; edits\[0\]\.find: /);
    assert.equal(await read(dir, 'src/a.ts'), FILES['src/a.ts']);
    assert.deepEqual(await applyCodemodRecipe(runner, dir, join(root, 'none.json'), ['src/a.ts']), {
      ok: false,
      error: 'cannot read the codemod file (ENOENT)',
    });
    assert.ok((await applyCodemodRecipe(runner, dir, good, ['src/a.ts'])).ok);
    assert.equal(await read(dir, 'src/a.ts'), "import { v4 } from 'dep';\nexport const id = v4();\n");
  });
});

test('the ladder applies a codemod recipe to the files its symptoms named, and refuses an unsafe one', { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-edits-ladder-'));
  try {
    const repo = join(root, 'checkout');
    for (const [path, text] of Object.entries(FILES)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
    }
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const library = join(root, 'library');
    await mkdir(join(library, 'codemods'), { recursive: true });
    await writeFile(join(library, 'codemods/dep-root.json'), JSON.stringify({ edits: [anchor] }));
    const make = (id: string, pattern: string) => {
      const recipe = validateRecipe({
        id,
        title: id,
        package: 'dep',
        from: '>=1 <2',
        to: '>=2 <3',
        symptoms: [{ pattern, tool: 'tsc' }],
        fix: { kind: 'codemod', ref: 'codemods/dep-root.json' },
      });
      if (!recipe.ok) throw new Error(recipe.error);
      return recipe.value;
    };
    const diagnostic = (file: string, message: string) => ({ tool: 'tsc', code: 'TS2307', message, file, line: 1 });
    const input: FixInput<null> = {
      pr: {
        facts: { authorLogin: 'renovate[bot]', title: 'Update dep to v2', changedFiles: ['package.json'] },
        ci: 'failing',
        bumps: [{ name: 'dep', from: '1.0.0', to: '2.0.0', kind: 'major' }],
      },
      diagnostics: [
        diagnostic('node_modules/@types/dep/index.d.ts', "Declaration mentions 'dep/v4' in a types package."),
        diagnostic('src/a.ts', "Cannot find module 'dep/v4' or its type declarations."),
        diagnostic('src/a.ts', "Cannot find module 'dep/v4' again."),
      ],
      context: null,
    };
    // Passes only once src/a.ts no longer imports the deep path.
    const check = "process.exit(require('fs').readFileSync('src/a.ts', 'utf8').includes('dep/v4') ? 1 : 0)";
    const result = await runFixLadder(input, {
      runner,
      workspace: createCopyWorkspace({ repoDir: repo, runner, tmpRoot: root }),
      recipes: [make('a-types-package', "mentions 'dep/v4' in a types"), make('b-deep-import', "Cannot find module 'dep/v4'")],
      recipeLibrary: library,
      checks: [{ name: 'check', command: process.execPath, args: ['-e', check] }],
    });
    assert.ok(result.ok, result.ok ? '' : result.error);
    // The recipe naming only an ignored file ranks first (longer pattern); it is refused before any check runs.
    assert.deepEqual(result.value.steps, [
      { kind: 'recipe', name: 'a-types-package', detail: '"node_modules/@types/dep/index.d.ts" is ignored by Git and not tracked', outcome: 'refused' },
      { kind: 'recipe', name: 'b-deep-import', outcome: 'applied' },
    ]);
    assert.equal(result.value.attempts[0]?.checks.length, 0);
    assert.match(result.value.diff ?? '', /^\+import \{ v4 \} from 'dep';$/m);
    assert.doesNotMatch(result.value.diff ?? '', /node_modules/);
    assert.equal(await read(repo, 'src/a.ts'), FILES['src/a.ts'], 'the checkout itself is never edited');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a codemod recipe edits every file its diagnostics name, past the evidence cap and through runner paths', { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bumpfix-edits-many-'));
  try {
    const repo = join(root, 'checkout');
    const count = 25; // more than MAX_MATCHED_DIAGNOSTICS, the evidence kept per symptom
    const names = Array.from({ length: count }, (_, i) => `src/m${i}.ts`);
    for (const name of names) {
      await mkdir(dirname(join(repo, name)), { recursive: true });
      await writeFile(join(repo, name), "import { v4 } from 'dep/v4';\n");
    }
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const library = join(root, 'library');
    await mkdir(join(library, 'codemods'), { recursive: true });
    await writeFile(join(library, 'codemods/dep-root.json'), JSON.stringify({ edits: [anchor] }));
    const recipe = validateRecipe({
      id: 'deep-import',
      title: 'deep import',
      package: 'dep',
      from: '>=1 <2',
      to: '>=2 <3',
      symptoms: [{ pattern: "Cannot find module 'dep/v4'", tool: 'tsc' }],
      fix: { kind: 'codemod', ref: 'codemods/dep-root.json' },
    });
    if (!recipe.ok) throw new Error(recipe.error);
    // tsc prints paths as given; the last one is an absolute path in a GitHub runner checkout.
    const diagnostics = names.map((name, i) => ({
      tool: 'tsc',
      code: 'TS2307',
      message: "Cannot find module 'dep/v4' or its type declarations.",
      file: i === count - 1 ? `/home/runner/work/app/app/${name}` : name,
      line: 1,
    }));
    const input: FixInput<null> = {
      pr: {
        facts: { authorLogin: 'renovate[bot]', title: 'Update dep to v2', changedFiles: ['package.json'] },
        ci: 'failing',
        bumps: [{ name: 'dep', from: '1.0.0', to: '2.0.0', kind: 'major' }],
      },
      diagnostics,
      context: null,
    };
    const check = `const fs = require('fs'); process.exit(${JSON.stringify(names)}.some((f) => fs.readFileSync(f, 'utf8').includes('dep/v4')) ? 1 : 0)`;
    const result = await runFixLadder(input, {
      runner,
      workspace: createCopyWorkspace({ repoDir: repo, runner, tmpRoot: root }),
      recipes: [recipe.value],
      recipeLibrary: library,
      checks: [{ name: 'check', command: process.execPath, args: ['-e', check] }],
    });
    assert.ok(result.ok, result.ok ? '' : result.error);
    assert.deepEqual(result.value.steps, [{ kind: 'recipe', name: 'deep-import', outcome: 'applied' }]);
    assert.equal(result.value.diff?.match(/^\+import \{ v4 \} from 'dep';$/gm)?.length, count);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
