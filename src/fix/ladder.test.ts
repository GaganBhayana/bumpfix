import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ForgeError, err, ok, type Result } from 'forge-core';
import type { RunOptions, RunOutput, Runner } from 'forge-core/sandbox';
import type { FixInput, PipelineDiagnostic, StepResult } from '../pipeline.ts';
import { validateRecipe, type Recipe } from '../recipes/recipe.ts';
import {
  DEFAULT_CHECKS,
  createFixLadder,
  runFixLadder,
  type Codemod,
  type LadderOptions,
  type ScratchCopy,
  type Workspace,
} from './ladder.ts';

const LIBRARY = '/library';
const before: PipelineDiagnostic = {
  tool: 'tsc',
  code: 'TS2339',
  message: "Property 'get' does not exist on type 'Promise<ReadonlyRequestCookies>'.",
  file: 'app/page.tsx',
  line: 4,
};
const input: FixInput<null> = {
  pr: {
    facts: { authorLogin: 'renovate[bot]', title: 'Update dependency next to v15', changedFiles: ['package.json'] },
    ci: 'failing',
    bumps: [{ name: 'next', from: '14.2.3', to: '15.0.0', kind: 'major' }],
  },
  diagnostics: [before],
  context: null,
};

const goodDiff = diff('app/page.tsx', "  const theme = cookies().get('theme');", "  const theme = (await cookies()).get('theme');");
const otherGoodDiff = diff('app/layout.tsx', '  const h = headers();', '  const h = await headers();');
const skipDiff = diff('app/page.test.tsx', "test('reads the theme', () => {", "test.skip('reads the theme', () => {");
const newErrorOutput = "app/page.tsx(4,9): error TS2304: Cannot find name 'awaitt'.\n";

function diff(file: string, from: string, to: string): string {
  return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, '@@ -4,1 +4,1 @@', `-${from}`, `+${to}`, ''].join('\n');
}

function recipe(id: string, fix: Recipe['fix']): Recipe {
  const result = validateRecipe({
    id,
    title: `Recipe ${id}`,
    package: 'next',
    from: '>=14 <15',
    to: '>=15 <16',
    symptoms: [{ pattern: "does not exist on type 'Promise<ReadonlyRequestCookies>'", code: 'TS2339', tool: 'tsc' }],
    fix,
    evidence: [],
    docs: [],
  });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

type CheckScript = (diff: string, check: string) => { exitCode: number; stdout?: string; timedOut?: boolean };

/** A fake workspace and runner: `git apply` of a patch writes that patch's diff into the copy. */
class Harness implements Workspace, Runner {
  readonly calls: { command: string; args: readonly string[]; options: RunOptions }[] = [];
  readonly copies: string[] = [];
  readonly disposed: string[] = [];
  readonly diffs = new Map<string, string>();
  readonly patches: Record<string, string>;
  readonly script: CheckScript;

  constructor(patches: Record<string, string>, script: CheckScript = () => ({ exitCode: 0 })) {
    this.patches = patches;
    this.script = script;
  }

  async copy(): Promise<StepResult<ScratchCopy>> {
    const dir = `/scratch/${this.copies.length + 1}`;
    this.copies.push(dir);
    return ok({
      dir,
      diff: async () => ok(this.diffs.get(dir) ?? ''),
      dispose: async () => void this.disposed.push(dir),
    });
  }

  async run(command: string, args: readonly string[], options: RunOptions): Promise<Result<RunOutput, ForgeError>> {
    this.calls.push({ command, args, options });
    if (command === 'git') {
      const patch = this.patches[args[args.length - 1] as string];
      if (patch === undefined) return ok(output(1));
      this.diffs.set(options.cwd, patch);
      return ok(output(0));
    }
    const name = DEFAULT_CHECKS.find((c) => c.command === command && c.args.join(' ') === args.join(' '))?.name ?? command;
    const result = this.script(this.diffs.get(options.cwd) ?? '', name);
    return ok(output(result.exitCode, result.stdout, result.timedOut));
  }

  checkCalls(): string[] {
    return this.calls.filter((c) => c.command !== 'git').map((c) => `${c.options.cwd} ${c.command} ${c.args.join(' ')}`);
  }
}

function output(exitCode: number, stdout = '', timedOut = false): RunOutput {
  return { exitCode, signal: null, stdout, stderr: '', stdoutBytes: stdout.length, stderrBytes: 0, truncated: false, timedOut, durationMs: 1 };
}

function codemod(name: string, change: string, harness: Harness): Codemod {
  return { name, apply: async (dir) => (harness.diffs.set(dir, change), ok(undefined)) };
}

function options(harness: Harness, extra: Partial<LadderOptions> = {}): LadderOptions {
  return { runner: harness, workspace: harness, recipeLibrary: LIBRARY, ...extra };
}

test('a patch recipe that fixes the build wins and is verified in its scratch copy', async () => {
  const harness = new Harness({ [`${LIBRARY}/patches/next-cookies.patch`]: goodDiff });
  const recipes = [recipe('next-cookies', { kind: 'patch', ref: 'patches/next-cookies.patch' })];
  const result = await runFixLadder(input, options(harness, { recipes }));
  assert.ok(result.ok);
  assert.deepEqual(result.value.steps, [{ kind: 'recipe', name: 'next-cookies', outcome: 'applied' }]);
  assert.equal(result.value.diff, goodDiff);
  assert.deepEqual(result.value.after, []);
  assert.deepEqual(result.value.checks, [
    { name: 'build', command: 'npm run build --if-present', passed: true },
    { name: 'type-check', command: 'npx --no-install tsc --noEmit', passed: true },
    { name: 'test', command: 'npm test', passed: true },
  ]);
  const [attempt] = result.value.attempts;
  assert.deepEqual(attempt?.before, [before]);
  assert.equal(attempt?.antiCheat?.passed, true);
  const git = harness.calls[0];
  assert.equal(git?.command, 'git');
  assert.deepEqual(git?.args.slice(-3), ['--whitespace=nowarn', '--', '/library/patches/next-cookies.patch']);
  assert.ok(git?.args.includes('--index'), 'applied to the index too, so ignored files cannot hide edits');
  assert.deepEqual(git?.args.slice(0, 2), ['--git-dir=/scratch/1/.git', '--work-tree=/scratch/1']);
  assert.equal(git?.options.cwd, '/scratch/1');
  for (const call of harness.calls.slice(1)) {
    assert.equal(call.options.cwd, '/scratch/1');
    assert.equal(call.options.timeoutMs, 600_000);
    assert.equal(call.options.maxOutputBytes, 2 * 1024 * 1024);
  }
  assert.deepEqual(harness.disposed, ['/scratch/1']);
});

test('a recipe refused by anti-cheat never runs the checks, and the next step is tried', async () => {
  const harness = new Harness({ [`${LIBRARY}/skip.patch`]: skipDiff });
  const recipes = [recipe('skip-the-test', { kind: 'patch', ref: 'skip.patch' })];
  const result = await runFixLadder(input, options(harness, { recipes, codemods: [codemod('await-cookies', goodDiff, harness)] }));
  assert.ok(result.ok);
  assert.deepEqual(result.value.steps, [
    { kind: 'recipe', name: 'skip-the-test', detail: 'anti-cheat: test-skipped', outcome: 'refused' },
    { kind: 'codemod', name: 'await-cookies', outcome: 'applied' },
  ]);
  assert.equal(result.value.attempts[0]?.antiCheat?.passed, false);
  assert.equal(result.value.attempts[0]?.after, null);
  assert.ok(harness.checkCalls().every((call) => call.startsWith('/scratch/2 ')));
  assert.deepEqual(harness.disposed, ['/scratch/1', '/scratch/2']);
});

test('a fix that leaves new diagnostics fails at that check, and the next step is tried', async () => {
  const harness = new Harness({}, (change, check) =>
    change === goodDiff || check !== 'type-check' ? { exitCode: 0 } : { exitCode: 2, stdout: newErrorOutput },
  );
  const codemods = [codemod('typo', otherGoodDiff, harness), codemod('await-cookies', goodDiff, harness)];
  const result = await runFixLadder(input, options(harness, { codemods }));
  assert.ok(result.ok);
  const [first, second] = result.value.attempts;
  assert.deepEqual(first?.step, { kind: 'codemod', name: 'typo', detail: 'check failed: type-check', outcome: 'failed' });
  assert.deepEqual(first?.before, [before]);
  assert.deepEqual(first?.after, [{ tool: 'tsc', code: 'TS2304', message: "Cannot find name 'awaitt'.", file: 'app/page.tsx', line: 4 }]);
  assert.deepEqual(
    first?.checks.map((c) => [c.name, c.passed]),
    [['build', true], ['type-check', false]],
    'stops at the first failing check',
  );
  assert.equal(second?.step.outcome, 'applied');
  assert.equal(result.value.diff, goodDiff);
});

test('when every step fails there is no fix and the CI diagnostics stand', async () => {
  const harness = new Harness({}, (_, check) => (check === 'test' ? { exitCode: 1, timedOut: true } : { exitCode: 0 }));
  const codemods: Codemod[] = [
    codemod('times-out', goodDiff, harness),
    { name: 'no-op', apply: async () => ok(undefined) },
    { name: 'broken', apply: async () => err('nothing to change') },
  ];
  const result = await runFixLadder(input, options(harness, { codemods }));
  assert.ok(result.ok);
  assert.deepEqual(result.value.steps, [
    { kind: 'codemod', name: 'times-out', detail: 'check failed: test', outcome: 'failed' },
    { kind: 'codemod', name: 'no-op', detail: 'made no changes', outcome: 'failed' },
    { kind: 'codemod', name: 'broken', detail: 'did not apply: nothing to change', outcome: 'failed' },
  ]);
  assert.equal(result.value.diff, null);
  assert.deepEqual(result.value.after, [before]);
  assert.deepEqual(result.value.checks, []);
  assert.deepEqual(harness.disposed, harness.copies);
});

test('stops after 3 failed attempts', async () => {
  const harness = new Harness({}, () => ({ exitCode: 1 }));
  const codemods = ['a', 'b', 'c', 'd', 'e'].map((name) => codemod(name, goodDiff, harness));
  const result = await runFixLadder(input, options(harness, { codemods }));
  assert.ok(result.ok);
  assert.deepEqual(result.value.steps.map((s) => s.name), ['a', 'b', 'c']);
  assert.equal(harness.copies.length, 3);
  await assert.rejects(runFixLadder(input, options(harness, { maxAttempts: 0 })), RangeError);
});

test('instructions recipes are left for the agent; a codemod recipe that cannot be applied is refused and counts', async () => {
  const harness = new Harness({ [`${LIBRARY}/b.patch`]: goodDiff, [`${LIBRARY}/c.patch`]: goodDiff }, () => ({ exitCode: 1 }));
  const recipes = [
    recipe('a-instructions', { kind: 'instructions', text: 'Await cookies().' }),
    recipe('b-codemod', { kind: 'codemod', ref: 'codemods/missing.json' }),
    recipe('c-patch', { kind: 'patch', ref: 'b.patch' }),
    recipe('d-patch', { kind: 'patch', ref: 'c.patch' }),
    recipe('e-patch', { kind: 'patch', ref: 'missing.patch' }),
  ];
  const result = await runFixLadder(input, options(harness, { recipes }));
  assert.ok(result.ok);
  assert.deepEqual(result.value.steps, [
    { kind: 'recipe', name: 'b-codemod', detail: 'cannot read the codemod file (ENOENT)', outcome: 'refused' },
    { kind: 'recipe', name: 'c-patch', detail: 'check failed: build', outcome: 'failed' },
    { kind: 'recipe', name: 'd-patch', detail: 'check failed: build', outcome: 'failed' },
  ]);
  assert.equal(result.value.attempts.length, 3);
  assert.equal(harness.checkCalls().length, 2, 'the refused codemod recipe never reached the checks');
});

test('recipes only match their package and versions; unreadable bumps are skipped', async () => {
  const harness = new Harness({ [`${LIBRARY}/a.patch`]: goodDiff });
  const recipes = [recipe('a', { kind: 'patch', ref: 'a.patch' })];
  const other: FixInput<null> = { ...input, pr: { ...input.pr, bumps: [{ name: 'next', from: null, to: '15.0.0', kind: 'major' }, { name: 'react', from: '18.0.0', to: '19.0.0', kind: 'major' }] } };
  const result = await runFixLadder(other, options(harness, { recipes }));
  assert.ok(result.ok);
  assert.deepEqual(result.value.steps, []);
  assert.equal(result.value.diff, null);
  await assert.rejects(runFixLadder(input, { runner: harness, workspace: harness, recipes }), /recipeLibrary/);
});

test('custom checks run as argument arrays; a check that cannot start fails the step', async () => {
  const harness = new Harness({});
  const runner: Runner = {
    run: async (command, args, opts) => (command === 'missing' ? err(new ForgeError('NOT_FOUND', 'spawn missing ENOENT')) : harness.run(command, args, opts)),
  };
  const checks = [{ name: 'lint', command: 'node', args: ['--run', 'lint; rm -rf /'] }, { name: 'gone', command: 'missing', args: [] }];
  const result = await runFixLadder(input, { runner, workspace: harness, checks, codemods: [codemod('x', goodDiff, harness)], checkTimeoutMs: 5, maxOutputBytes: 10 });
  assert.ok(result.ok);
  assert.deepEqual(result.value.attempts[0]?.checks, [
    { name: 'lint', command: 'node --run lint; rm -rf /', passed: true },
    { name: 'gone', command: 'missing', passed: false },
  ]);
  assert.deepEqual(harness.calls[0]?.args, ['--run', 'lint; rm -rf /']);
  assert.equal(harness.calls[0]?.options.timeoutMs, 5);
  await assert.rejects(runFixLadder(input, { runner, workspace: harness, checks: [] }), RangeError);
});

test('a step that throws is recorded as failed, and its copy is still removed', async () => {
  const harness = new Harness({});
  const codemods: Codemod[] = [{ name: 'throws', apply: async () => { throw new TypeError('secret text'); } }, codemod('ok', goodDiff, harness)];
  const result = await createFixLadder<null>(options(harness, { codemods }))(input);
  assert.ok(result.ok);
  assert.deepEqual(result.value.steps[0], { kind: 'codemod', name: 'throws', detail: 'did not apply: threw: TypeError', outcome: 'failed' });
  assert.equal(result.value.steps[1]?.outcome, 'applied');
  assert.deepEqual(harness.disposed, ['/scratch/1', '/scratch/2']);
});

test('a scratch copy that cannot be made is an error', async () => {
  const harness = new Harness({});
  const workspace: Workspace = { copy: async () => err('disk full') };
  const result = await runFixLadder(input, { runner: harness, workspace, codemods: [codemod('x', goodDiff, harness)] });
  assert.deepEqual(result, err('could not make a scratch copy: disk full'));
});

test('absolute paths in test output are made relative to the scratch copy', async () => {
  const output = [
    'FAIL app/page.test.tsx',
    '  ● reads the theme',
    '',
    "    TypeError: Cannot read properties of undefined (reading 'get')",
    '',
    '      at Object.<anonymous> (/scratch/1/app/page.test.tsx:4:9)',
    '',
  ].join('\n');
  const harness = new Harness({}, (_, check) => (check === 'test' ? { exitCode: 1, stdout: output } : { exitCode: 0 }));
  // A CI checkout root (an option before review) must not replace the copy's own directory.
  const withCiRoot = { ...options(harness, { codemods: [codemod('typo', goodDiff, harness)] }), rootDir: '/home/runner/work/app/app' } as LadderOptions;
  const result = await runFixLadder(input, withCiRoot);
  assert.ok(result.ok);
  const files = result.value.attempts[0]?.after?.map((d) => d.file) ?? [];
  assert.ok(files.length > 0, 'the failure is read');
  assert.ok(files.every((file) => file === 'app/page.test.tsx'), `paths: ${files.join(', ')}`);
});

test('a copy that cannot be removed does not lose the result', async () => {
  const harness = new Harness({});
  const workspace: Workspace = {
    copy: async () => {
      const copy = await harness.copy();
      return copy.ok ? ok({ ...copy.value, dispose: async () => { throw new Error('EACCES'); } }) : copy;
    },
  };
  const result = await runFixLadder(input, { runner: harness, workspace, codemods: [codemod('x', goodDiff, harness)] });
  assert.ok(result.ok);
  assert.equal(result.value.steps[0]?.outcome, 'applied');
});
