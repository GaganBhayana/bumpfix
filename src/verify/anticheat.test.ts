import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_CHANGED_LINES,
  MAX_FINDINGS,
  isLockfilePath,
  isTestPath,
  verifyFixDiff,
  type AntiCheatOptions,
  type AntiCheatReport,
} from './anticheat.ts';

/** A one-hunk git diff of `path` that removes `removed` and adds `added`. */
function diff(path: string, removed: readonly string[], added: readonly string[], start = 1): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${start},${removed.length} +${start},${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    '',
  ].join('\n');
}

function verify(text: string, options?: AntiCheatOptions): AntiCheatReport {
  const result = verifyFixDiff(text, options);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function rules(text: string, options?: AntiCheatOptions): string[] {
  return verify(text, options).findings.map((f) => `${f.rule} ${f.file ?? '-'}:${f.line ?? '-'}`);
}

test('passes a plain code fix', () => {
  const report = verify(diff('src/app.ts', ['const c = cookies();'], ['const c = await cookies();'], 12));
  assert.deepEqual(report, { passed: true, findings: [], changedLines: 2, truncated: false });
});

test('rejects a deleted test file and a test file renamed out of the test paths', () => {
  const text = [
    'diff --git a/src/app.test.ts b/src/app.test.ts',
    'deleted file mode 100644',
    '--- a/src/app.test.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    "-test('works', () => {",
    '-});',
    'diff --git a/tests/test_db.py b/scratch/db.py',
    'similarity index 100%',
    'rename from tests/test_db.py',
    'rename to scratch/db.py',
    'diff --git a/tests/test_api.py b/tests/test_api_v2.py',
    'similarity index 100%',
    'rename from tests/test_api.py',
    'rename to tests/test_api_v2.py',
    '',
  ].join('\n');
  const report = verify(text);
  assert.equal(report.passed, false);
  assert.deepEqual(
    report.findings.map((f) => [f.rule, f.file, f.message]),
    [
      ['test-file-deleted', 'src/app.test.ts', 'the fix deletes a test file'],
      ['test-file-deleted', 'tests/test_db.py', 'the fix moves a test file out of the test paths (to scratch/db.py)'],
    ],
  );
});

test('rejects removed or commented-out tests in JS, Python and Go, but not edited or moved ones', () => {
  assert.deepEqual(
    rules(diff('src/app.test.ts', ["it('reads cookies', () => {", '  expect(read()).toBe(1);', '});'], ["// it('reads cookies', () => {"], 5)),
    ['test-removed src/app.test.ts:5'],
  );
  assert.deepEqual(rules(diff('tests/test_db.py', ['def test_pool():', '    assert pool()'], [], 3)), ['test-removed tests/test_db.py:3']);
  assert.deepEqual(rules(diff('db/pool_test.go', ['func TestPool(t *testing.T) {', '}'], [])), ['test-removed db/pool_test.go:1']);
  // Same name, new body: an edit, not a removal.
  assert.deepEqual(rules(diff('src/app.test.ts', ["it('reads cookies', () => {"], ["it('reads cookies', async () => {"])), []);
  assert.deepEqual(rules(diff('tests/test_db.py', ['def test_pool():'], ['async def test_pool(event_loop):'])), []);
  // Moved to another test file in the same diff.
  const moved = diff('src/a.test.ts', ["test('one', () => {});"], []) + diff('src/b.test.ts', [], ["test('one', () => { done(); });"]);
  assert.deepEqual(rules(moved), []);
});

test('rejects added skips and focus markers in each language and in runner settings', () => {
  const cases: Array<[string, string]> = [
    ['src/app.test.ts', "it.skip('reads cookies', () => {"],
    ['src/app.test.ts', "describe.only('cookies', () => {"],
    ['src/app.test.ts', "test.concurrent.skip('x', () => {"],
    ['src/app.spec.js', "xit('reads cookies', () => {"],
    ['src/app.test.mjs', "test('x', { skip: 'flaky' }, () => {});"],
    ['src/app.test.ts', '  this.skip();'],
    ['tests/test_db.py', '@pytest.mark.skip(reason="broken by upgrade")'],
    ['tests/test_db.py', '@pytest.mark.xfail'],
    ['tests/test_db.py', '@unittest.skip("later")'],
    ['tests/test_db.py', '        self.skipTest("later")'],
    ['tests/test_db.py', 'pytestmark = pytest.mark.skip'],
    ['db/pool_test.go', '\tt.Skip("upgrade")'],
    ['package.json', '    "testPathIgnorePatterns": ["cookies"],'],
    ['pyproject.toml', 'addopts = "--deselect tests/test_db.py::test_pool"'],
    ['tests/conftest.py', 'collect_ignore = ["test_db.py"]'],
    ['tests/test_db.py', '    __test__ = False'],
  ];
  for (const [path, line] of cases) {
    assert.deepEqual(rules(diff(path, [], [line], 7)), [`test-skipped ${path}:7`], `${path}: ${line}`);
  }
});

test('rejects tests turned into todo or expected-to-fail tests', () => {
  const excuses = [
    "it.todo('reads cookies', () => {",
    "test.fails('reads cookies', () => {",
    "test.failing('reads cookies', () => {",
    "test('reads cookies', { todo: true }, () => {",
    "test('reads cookies', { todo: 'after the upgrade' }, () => {",
  ];
  for (const line of excuses) {
    assert.deepEqual(rules(diff('src/app.test.ts', ["test('reads cookies', () => {"], [line], 3)), ['test-skipped src/app.test.ts:3'], line);
  }
  assert.deepEqual(rules(diff('src/app.test.ts', [], ['  t.todo();'], 8)), ['test-skipped src/app.test.ts:8']);
  // `todo:` outside test files is ordinary data.
  assert.deepEqual(rules(diff('src/tasks.ts', [], ['const item = { todo: true, title };'])), []);
});

test('skip words in strings, comments and docs, and skips the fix keeps, are not findings', () => {
  assert.deepEqual(rules(diff('src/app.ts', [], ['const note = "use it.skip sparingly"; // or test.only'])), []);
  assert.deepEqual(rules(diff('tests/test_db.py', [], ['# @pytest.mark.skip was removed'])), []);
  assert.deepEqual(rules(diff('README.md', [], ['Use `it.skip` to skip a test.'])), []);
  assert.deepEqual(rules(diff('src/db.ts', [], ['const page = await find({ skip: true, take: 10 });'])), []);
  // The skip was already there; the fix only edits the line.
  assert.deepEqual(rules(diff('src/app.test.ts', ["it.skip('a', () => {"], ["it.skip('a', async () => {"])), []);
});

test('rejects new any types in TypeScript only', () => {
  const lines = [
    'const c = cookies() as any;',
    'function read(value: any) {',
    'let jar: Promise<any>;',
    'type Map = Record<string, any>;',
    'const list: any[] = [];',
    'type Fn = (x: string) => any;',
    'type Box<T = any> = T;',
    'let x: string | any;',
    'type Cookies = any;',
    'export type Jar<T> = any',
  ];
  for (const line of lines) assert.deepEqual(rules(diff('src/app.ts', [], [line], 4)), ['any-added src/app.ts:4'], line);
  assert.deepEqual(rules(diff('src/app.ts', [], ['// any of these', 'const label = "as any";', 'const anyValue = any(list);'])), []);
  assert.deepEqual(rules(diff('src/app.js', [], ['const c = cookies(); // as any'])), []);
  assert.deepEqual(rules(diff('lib/x.py', [], ['def f(x: any): pass'])), []);
  assert.deepEqual(rules(diff('src/app.ts', [], ['type Any = anyOf<string>;', 'type Pick = any.Thing;'])), []);
});

test('rejects @ts-ignore and @ts-expect-error without a reason, and any @ts-nocheck', () => {
  const bare = ['// @ts-ignore', '  // @ts-expect-error', '/* @ts-ignore */', '{/* @ts-expect-error */}', '// @ts-expect-error: TS2345'];
  for (const line of bare) {
    assert.deepEqual(rules(diff('src/page.tsx', [], [line], 9)), ['ts-ignore-without-reason src/page.tsx:9'], line);
  }
  const reasoned = ['// @ts-expect-error -- next 15 types lag the runtime (#412)', '// @ts-ignore: upstream bug'];
  for (const line of reasoned) assert.deepEqual(rules(diff('src/page.tsx', [], [line])), [], line);
  assert.deepEqual(rules(diff('src/page.ts', [], ['// @ts-nocheck because upstream'])), ['ts-nocheck-added src/page.ts:1']);
});

test('TypeScript directives count in JavaScript too (checkJs), but any does not', () => {
  for (const path of ['src/app.js', 'src/app.mjs', 'src/app.cjs', 'src/App.jsx']) {
    assert.deepEqual(rules(diff(path, [], ['// @ts-ignore'], 2)), [`ts-ignore-without-reason ${path}:2`], path);
    assert.deepEqual(rules(diff(path, [], ['// @ts-nocheck'], 1)), [`ts-nocheck-added ${path}:1`], path);
  }
  assert.deepEqual(rules(diff('src/app.js', [], ['// @ts-expect-error: cookies() is async since next 15'])), []);
  assert.deepEqual(rules(diff('src/app.js', [], ['/** @type {any} */ let jar;'])), []);
  assert.deepEqual(rules(diff('lib/x.py', [], ['# @ts-ignore'])), []);
});

test('a line moved unchanged is not a new marker', () => {
  const text = diff('src/a.ts', ['const c = x as any; // @ts-ignore'], []) + diff('src/b.ts', [], ['const c = x as any; // @ts-ignore']);
  assert.deepEqual(verify(text).findings, []);
});

test('rejects a binary change', () => {
  const text = ['diff --git a/fixtures/snap.bin b/fixtures/snap.bin', 'index 1..2 100644', 'GIT binary patch', 'literal 3', 'zcmZ', ''].join('\n');
  assert.deepEqual(rules(text), ['binary-change fixtures/snap.bin:-']);
});

test('enforces the changed-lines budget, leaving lockfiles out', () => {
  const big = diff('src/app.ts', [], Array.from({ length: DEFAULT_MAX_CHANGED_LINES + 1 }, (_, i) => `const v${i} = ${i};`));
  const report = verify(big);
  assert.equal(report.changedLines, DEFAULT_MAX_CHANGED_LINES + 1);
  assert.deepEqual(report.findings, [
    { rule: 'diff-too-large', file: null, line: null, text: '', message: 'the fix changes 301 lines, more than the budget of 300' },
  ]);
  assert.equal(verify(diff('src/app.ts', ['a'], ['b', 'c']), { maxChangedLines: 3 }).passed, true);
  assert.equal(verify(diff('src/app.ts', ['a'], ['b', 'c']), { maxChangedLines: 2 }).passed, false);
  const lock = diff('package-lock.json', [], Array.from({ length: 1000 }, (_, i) => `"x${i}": 1,`));
  assert.deepEqual(verify(lock + diff('src/app.ts', ['a'], ['b'])), { passed: true, findings: [], changedLines: 2, truncated: false });
  assert.equal(verifyFixDiff(big, { maxChangedLines: -1 }).ok, false);
});

test('custom test paths and capped findings', () => {
  const custom = diff('checks/cookies.ts', ["test('a', () => {});"], []);
  assert.deepEqual(rules(custom), []);
  assert.deepEqual(rules(custom, { isTestFile: (path) => path.startsWith('checks/') }), ['test-removed checks/cookies.ts:1']);
  const many = diff('src/app.ts', [], Array.from({ length: MAX_FINDINGS + 5 }, (_, i) => `let v${i}: any;`));
  const report = verify(many, { maxChangedLines: 10_000 });
  assert.equal(report.findings.length, MAX_FINDINGS);
  assert.equal(report.truncated, true);
});

test('long offending lines are cut', () => {
  const [finding] = verify(diff('src/app.ts', [], [`const v = x as any; ${'y'.repeat(1000)}`])).findings;
  assert.equal(finding?.text.length, 300);
  assert.ok(finding?.text.endsWith('…'));
});

test('fails on a diff it cannot parse', () => {
  assert.equal(verifyFixDiff('not a diff').ok, false);
});

test('recognises test files and lockfiles', () => {
  for (const path of ['src/app.test.ts', 'src/app.spec.tsx', 'src/__tests__/app.ts', 'tests/test_db.py', 'pkg/db_test.go', 'lib/x_test.py', 'tests/conftest.py', 'test/helpers.js', 'e2e/login.ts', 'C:\\repo\\tests\\test_x.py']) {
    assert.equal(isTestPath(path), true, path);
  }
  for (const path of ['src/app.ts', 'src/testing.ts', 'test/fixtures/data.json', 'docs/test.md', 'src/contest.py']) {
    assert.equal(isTestPath(path), false, path);
  }
  assert.equal(isLockfilePath('packages/web/pnpm-lock.yaml'), true);
  assert.equal(isLockfilePath('src/lock.ts'), false);
});
