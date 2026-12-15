import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_TEST_FAILURES,
  MAX_TEST_LOG_LENGTH,
  MAX_TEST_MESSAGE_LENGTH,
  parseJestLog,
  type JestLogOptions,
  type TestFailure,
} from './jest.ts';

function fixture(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/jest/${name}`, import.meta.url), 'utf8');
}

function parse(text: string, options?: JestLogOptions): TestFailure[] {
  const result = parseJestLog(text, options);
  if (!result.ok) throw new Error(result.error);
  assert.equal(result.value.truncated, false);
  return [...result.value.failures];
}

function jestBlock(title: string, body: string[], file = 'src/a.test.ts'): string {
  return [`FAIL ${file}`, `  ● ${title}`, '', ...body.map((line) => (line === '' ? '' : `    ${line}`)), ''].join('\n');
}

test('reads a Jest run from GitHub Actions: assertion, snapshot, suite and thrown errors', () => {
  const failures = parse(fixture('jest-actions.txt'));
  assert.deepEqual(
    failures.map((f) => [f.kind, f.code, f.testFile, f.test, f.file, f.line, f.col]),
    [
      ['assertion', 'toBe', 'src/utils/format.test.ts', 'formatDate › formats with a locale', 'src/utils/format.test.ts', 12, 17],
      ['snapshot', 'toMatchSnapshot', 'src/utils/format.test.ts', 'formatDate › renders the header', 'src/utils/format.test.ts', 21, 22],
      ['suite', 'Error', 'src/api/client.test.ts', null, 'src/api/client.ts', 1, 1],
      ['error', 'TypeError', 'src/parse/parse.test.ts', 'parse › rejects bad input', 'src/parse/parse.ts', 4, 22],
    ],
  );
  assert.ok(failures.every((f) => f.tool === 'jest'));
  assert.deepEqual(failures[0]!.titles, ['formatDate', 'formats with a locale']);
  assert.equal(
    failures[0]!.message,
    'expect(received).toBe(expected) // Object.is equality\n\nExpected: "15 Dec 2026"\nReceived: "Dec 15, 2026"',
  );
  assert.match(failures[1]!.message, /^expect\(received\)\.toMatchSnapshot\(\)\n\nSnapshot name: `formatDate renders the header 1`\n/);
  assert.match(failures[1]!.message, /\+ <h1 class="title">Hello<\/h1>$/);
  assert.equal(
    failures[2]!.message,
    "Cannot find module 'node-fetch' from 'src/api/client.ts'\n\nRequire stack:\n  src/api/client.ts\n  src/api/client.test.ts",
  );
});

test('reads Vitest Failed Suites and Failed Tests sections with CRLF line ends', () => {
  const failures = parse(fixture('vitest-crlf.txt'));
  assert.deepEqual(
    failures.map((f) => [f.kind, f.code, f.testFile, f.test, f.file, f.line, f.col]),
    [
      ['suite', 'Error', 'src/legacy.test.ts', null, 'src/legacy.test.ts', null, null],
      ['assertion', 'AssertionError', 'src/math.test.ts', 'add › adds negatives', 'src/math.test.ts', 8, 15],
      ['assertion', 'AssertionError', 'src/math.test.ts', 'add › adds large numbers', 'src/math.test.ts', 8, 15],
      ['snapshot', 'Error', 'src/view.test.ts', 'View › renders', 'src/view.ts', 14, 9],
    ],
  );
  assert.ok(failures.every((f) => f.tool === 'vitest'));
  assert.equal(failures[1]!.message, 'AssertionError: expected -1 to be -3 // Object.is equality\n\n- Expected\n+ Received\n\n- -3\n+ -1');
  assert.equal(failures[2]!.message, failures[1]!.message, 'headers sharing one error each get it');
  assert.match(failures[3]!.message, /^Error: Snapshot `View > renders 1` mismatched\n/);
  assert.ok(!failures.some((f) => f.testFile === 'src/never.test.ts'), 'the Unhandled Errors section is not read');
});

test('classifies matchers, timeouts and inline snapshots', () => {
  const log = [
    jestBlock('calls › never calls the hook', ['expect(jest.fn()).not.toHaveBeenCalled()', '', 'Expected number of calls: 0']),
    jestBlock('async › resolves', ['expect(received).resolves.toEqual(expected) // deep equality']),
    jestBlock('errors › throws', ['expect(received).toThrowErrorMatchingInlineSnapshot(snapshot)']),
    jestBlock('slow › waits', ['thrown: "Exceeded timeout of 5000 ms for a test.', 'Add a timeout value to this test."']),
    jestBlock('node › asserts', ['AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:']),
  ].join('\n');
  assert.deepEqual(
    parse(log).map((f) => [f.kind, f.code, f.test]),
    [
      ['assertion', 'toHaveBeenCalled', 'calls › never calls the hook'],
      ['assertion', 'toEqual', 'async › resolves'],
      ['snapshot', 'toThrowErrorMatchingInlineSnapshot', 'errors › throws'],
      ['error', 'Error', 'slow › waits'],
      ['assertion', 'AssertionError', 'node › asserts'],
    ],
  );
});

test('finds the first in-repo frame and makes paths repo-relative', () => {
  const frames = (lines: string[], options?: JestLogOptions) =>
    parse(jestBlock('t', ['Error: x', '', ...lines]), options).map((f) => [f.file, f.line, f.col]);
  assert.deepEqual(frames(['at Object.<anonymous> (src/(marketing)/page.test.tsx:3:9)']), [['src/(marketing)/page.test.tsx', 3, 9]]);
  assert.deepEqual(frames(['at D:\\a\\web\\web\\src\\x.ts:3:4']), [['src\\x.ts', 3, 4]]);
  assert.deepEqual(frames(['at run (file:///home/runner/work/web/web/src/run.mjs:2:1)']), [['src/run.mjs', 2, 1]]);
  assert.deepEqual(frames(['at go (/__w/web/web/lib/go.js:7:3)']), [['lib/go.js', 7, 3]]);
  assert.deepEqual(frames(['at go (/srv/app/lib/go.js:7:3)'], { rootDir: '/srv/app' }), [['lib/go.js', 7, 3]]);
  assert.deepEqual(
    frames([
      'at Resolver.resolve (node_modules/.pnpm/jest-resolve@29.7.0/node_modules/jest-resolve/build/index.js:1:1)',
      'at new Promise (<anonymous>)',
      'at processTicksAndRejections (node:internal/process/task_queues:95:5)',
    ]),
    [['src/a.test.ts', null, null]],
    'no in-repo frame: the test file with no line',
  );
});

test('reads Vitest frames whose method name has spaces', () => {
  const frame = (line: string) => {
    const log = ['⎯⎯⎯ Failed Tests 1 ⎯⎯⎯', ' FAIL  src/a.test.ts > a > b', 'TypeError: boom', line, '', ' Test Files  1 failed (1)'];
    return parse(log.join('\n')).map((f) => [f.file, f.line, f.col]);
  };
  assert.deepEqual(frame(' ❯ new Foo src/foo.ts:3:9'), [['src/foo.ts', 3, 9]]);
  assert.deepEqual(frame(' ❯ async runTest src/run.ts:4:1'), [['src/run.ts', 4, 1]]);
  assert.deepEqual(frame(' ❯ go src/my dir/x.ts:5:2'), [['src/my dir/x.ts', 5, 2]]);
  assert.deepEqual(frame(' ❯ Foo.bar a.test.ts:6:3'), [['a.test.ts', 6, 3]]);
});

test('reads Jest FAIL headers with --logHeapUsage details', () => {
  const testFile = (header: string) => parse([header, '  ● a › b', '', '    Error: x', ''].join('\n'))[0]!.testFile;
  assert.equal(testFile('FAIL src/a.test.ts (5.21 s, 312 MB heap size)'), 'src/a.test.ts');
  assert.equal(testFile('FAIL src/a.test.ts (312 MB heap size)'), 'src/a.test.ts');
  assert.equal(testFile('FAIL src/a.test.ts (fixture)'), 'src/a.test.ts (fixture)', 'other parentheses are part of the path');
});

test('reads only location-less V8 frames as frames inside a Jest message', () => {
  const [failure] = parse(
    jestBlock('t', ['Error: expected', 'at least one item (got 0)', 'more text', '', '  at new Promise (<anonymous>)', '  at async Promise.all (index 0)', '  at go (src/go.ts:2:3)']),
  );
  assert.equal(failure!.message, 'Error: expected\nat least one item (got 0)\nmore text');
  assert.deepEqual([failure!.file, failure!.line, failure!.col], ['src/go.ts', 2, 3]);
});

test('keeps message lines that only look like frames, and reads a Jest project badge', () => {
  const [failure] = parse(
    ['FAIL  web  src/list.test.ts (1.2 s)', '  ● list › has items', '', '    Error: expected', '    at least one item', '', '      at src/list.ts:5:2'].join('\n'),
  );
  assert.equal(failure!.testFile, 'src/list.test.ts');
  assert.equal(failure!.message, 'Error: expected\nat least one item');
  assert.deepEqual([failure!.file, failure!.line, failure!.col], ['src/list.ts', 5, 2]);
});

test('ignores blocks outside a FAIL section, Console blocks and lines after the summary', () => {
  const log = [
    '● Validation Warning:',
    '  Unknown option "foo"',
    'PASS src/ok.test.ts',
    '  ● not a failure',
    jestBlock('Console', ['console.warn', '  careful', '', '  at warn (src/a.ts:1:1)']),
    'Test Suites: 1 failed, 1 total',
    '  ● after the summary',
    '    Error: nope',
  ].join('\n');
  assert.deepEqual(parse(log), []);
});

test('never throws on empty, binary or hostile input', () => {
  assert.deepEqual(parse(''), []);
  assert.deepEqual(parse('\u0000\uFFFF\uD800 ● FAIL ⎯⎯ ❯ at ('.repeat(100)), []);
  assert.deepEqual(parseJestLog(42 as unknown as string), { ok: false, error: 'the log must be a string' });
  const long = parseJestLog('x'.repeat(MAX_TEST_LOG_LENGTH + 1));
  assert.equal(long.ok, false);
  const start = performance.now();
  const hostile = [
    'FAIL ' + 'a'.repeat(100_000),
    '  ● ' + ' › '.repeat(50_000),
    '    expect(' + '('.repeat(100_000),
    '    at ' + ' ('.repeat(50_000) + ':1',
    '    at x (' + ':1'.repeat(50_000) + ')',
    '⎯'.repeat(100_000) + 'x⎯',
    ' FAIL  ' + ' > '.repeat(50_000),
    ' ❯ ' + 'a '.repeat(50_000) + ':1:',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'.repeat(1000),
  ].join('\n');
  const result = parseJestLog(hostile.repeat(5));
  assert.ok(result.ok);
  assert.ok(performance.now() - start < 2000, `took ${performance.now() - start} ms`);
});

test('caps long messages and the number of failures', () => {
  const [failure] = parse(jestBlock('t', ['Error: big', ...Array.from({ length: 2000 }, (_, i) => `+ line ${i}`)]));
  assert.equal(failure!.message.length, MAX_TEST_MESSAGE_LENGTH);
  assert.ok(failure!.message.endsWith('…'));

  const many = Array.from({ length: MAX_TEST_FAILURES + 5 }, (_, i) => `  ● t › case ${i}\n\n    Error: ${i}\n`);
  const result = parseJestLog(`FAIL src/a.test.ts\n${many.join('\n')}`);
  assert.ok(result.ok);
  assert.equal(result.value.failures.length, MAX_TEST_FAILURES);
  assert.equal(result.value.truncated, true);
});
