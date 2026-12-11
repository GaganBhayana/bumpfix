import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_TSC_DIAGNOSTICS,
  MAX_TSC_LOG_LENGTH,
  MAX_TSC_MESSAGE_LENGTH,
  parseTscLog,
  type TscDiagnostic,
} from './tsc.ts';

function fixture(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/tsc/${name}`, import.meta.url), 'utf8');
}

function parse(text: string): TscDiagnostic[] {
  const result = parseTscLog(text);
  if (!result.ok) throw new Error(result.error);
  assert.equal(result.value.truncated, false);
  return [...result.value.diagnostics];
}

function at(file: string, line: number, col: number, code: string, message: string): TscDiagnostic {
  return { tool: 'tsc', code, category: 'error', message, file, line, col };
}

test('reads a GitHub Actions log with timestamps, ##[error] prefixes and message chains', () => {
  assert.deepEqual(parse(fixture('actions-plain.txt')), [
    at('src/app/cookies.ts', 12, 26, 'TS2339', "Property 'get' does not exist on type 'Promise<ReadonlyRequestCookies>'."),
    at(
      'src/server/router.ts',
      40,
      7,
      'TS2322',
      [
        "Type '{ path: string; handler: (req: Request) => Response; }' is not assignable to type 'Route'.",
        "  Types of property 'handler' are incompatible.",
        "    Type '(req: Request) => Response' is not assignable to type 'Handler<unknown>'.",
        "      Type 'Response' is not assignable to type 'Promise<Response>'.",
      ].join('\n'),
    ),
    at('src/legacy/index.ts', 3, 10, 'TS2305', `Module '"zod"' has no exported member 'ZodSchema'.`),
  ]);
});

test('reads pretty output with colours and CRLF, skipping code frames, related locations and the summary', () => {
  assert.deepEqual(parse(fixture('pretty-crlf.txt')), [
    at('src/app/cookies.ts', 12, 26, 'TS2339', "Property 'get' does not exist on type 'Promise<ReadonlyRequestCookies>'."),
    at('src/server/router.ts', 40, 7, 'TS2322', "Type 'number' is not assignable to type 'string'.\n  Types of property 'id' are incompatible."),
  ]);
});

test('keeps interleaved Turborepo tasks apart and removes their prefixes', () => {
  assert.deepEqual(parse(fixture('turbo-monorepo.txt')), [
    at(
      'src/routes/user.ts',
      8,
      15,
      'TS2345',
      "Argument of type 'string | undefined' is not assignable to parameter of type 'string'.\n  Type 'undefined' is not assignable to type 'string'.",
    ),
    at('src/pages/index.tsx', 21, 9, 'TS2741', "Property 'alt' is missing in type '{ src: string; }' but required in type 'ImageProps'."),
    at('src/pages/index.tsx', 30, 1, 'TS2304', "Cannot find name 'useFormState'."),
  ]);
});

test('removes a pnpm workspace prefix from headers and chain lines', () => {
  const log = [
    'packages/api typecheck$ tsc --noEmit',
    "packages/api typecheck: src/db.ts(4,3): error TS2322: Type 'null' is not assignable to type 'Pool'.",
    "packages/api typecheck:   Type 'null' is not assignable to type 'Pool'.",
    'packages/api typecheck: Failed',
  ].join('\n');
  assert.deepEqual(parse(log), [
    at('src/db.ts', 4, 3, 'TS2322', "Type 'null' is not assignable to type 'Pool'.\n  Type 'null' is not assignable to type 'Pool'."),
  ]);
});

test('removes concurrently, Yarn foreach and Lerna prefixes from headers and chain lines', () => {
  const cases = ['[0] ', '[tsc] ', '[@acme/web]: ', '@acme/web: '];
  for (const prefix of cases) {
    const log = [
      `${prefix}> tsc --noEmit`,
      `${prefix}src/db.ts(4,3): error TS2322: Type 'null' is not assignable to type 'Pool'.`,
      `${prefix}  Type 'null' is not assignable to type 'Pool'.`,
      `${prefix}src/app.ts:9:1 - error TS2304: Cannot find name 'x'.`,
    ].join('\n');
    assert.deepEqual(
      parse(log),
      [
        at('src/db.ts', 4, 3, 'TS2322', "Type 'null' is not assignable to type 'Pool'.\n  Type 'null' is not assignable to type 'Pool'."),
        at('src/app.ts', 9, 1, 'TS2304', "Cannot find name 'x'."),
      ],
      prefix,
    );
  }
});

test('keeps chains apart when concurrently interleaves two tasks', () => {
  const log = [
    "[api] src/a.ts(1,1): error TS2322: Type 'A' is not assignable to type 'B'.",
    "[web] src/b.tsx(2,2): error TS2741: Property 'alt' is missing.",
    "[api]   Type 'A' is missing 'b'.",
    "[web]   'alt' is declared here.",
  ].join('\n');
  assert.deepEqual(parse(log), [
    at('src/a.ts', 1, 1, 'TS2322', "Type 'A' is not assignable to type 'B'.\n  Type 'A' is missing 'b'."),
    at('src/b.tsx', 2, 2, 'TS2741', "Property 'alt' is missing.\n  'alt' is declared here."),
  ]);
});

test('keeps paths with spaces, parentheses and Windows drive letters whole', () => {
  const log = [
    "src/my dir(1)/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    String.raw`C:\Users\dev\My App\src\index.ts(10,2): error TS1005: ';' expected.`,
    String.raw`D:\a\repo\src\util (old).ts:3:14 - error TS7006: Parameter 'x' implicitly has an 'any' type.`,
  ].join('\r\n');
  assert.deepEqual(parse(log), [
    at('src/my dir(1)/a.ts', 1, 7, 'TS2322', "Type 'string' is not assignable to type 'number'."),
    at(String.raw`C:\Users\dev\My App\src\index.ts`, 10, 2, 'TS1005', "';' expected."),
    at(String.raw`D:\a\repo\src\util (old).ts`, 3, 14, 'TS7006', "Parameter 'x' implicitly has an 'any' type."),
  ]);
});

test('takes the first location when the message itself looks like one', () => {
  const log = "src/a.ts(2,3): error TS2345: Argument of type '(x: number) => void' mentions b.ts(4,5): error TS1: x";
  assert.deepEqual(parse(log), [
    at('src/a.ts', 2, 3, 'TS2345', "Argument of type '(x: number) => void' mentions b.ts(4,5): error TS1: x"),
  ]);
});

test('keeps diagnostics with no file, and warning and message categories', () => {
  const log = [
    "error TS5083: Cannot read file '/repo/tsconfig.base.json'.",
    "##[error]error TS5023: Unknown compiler option '--strictest'.",
    "src/a.ts(1,1): warning TS6133: 'x' is declared but its value is never read.",
    'message TS6032: File change detected. Starting incremental compilation...',
  ].join('\n');
  assert.deepEqual(parse(log), [
    { tool: 'tsc', code: 'TS5083', category: 'error', message: "Cannot read file '/repo/tsconfig.base.json'.", file: null, line: null, col: null },
    { tool: 'tsc', code: 'TS5023', category: 'error', message: "Unknown compiler option '--strictest'.", file: null, line: null, col: null },
    { tool: 'tsc', code: 'TS6133', category: 'warning', message: "'x' is declared but its value is never read.", file: 'src/a.ts', line: 1, col: 1 },
    { tool: 'tsc', code: 'TS6032', category: 'message', message: 'File change detected. Starting incremental compilation...', file: null, line: null, col: null },
  ]);
});

test('ignores lines that are not diagnostics', () => {
  const log = [
    'Found 3 errors in 2 files.',
    'Errors  Files',
    '     2  src/a.ts:4',
    "src/a.ts(0,1): error TS2322: line 0 is not a position",
    'src/a.ts(1,1): error: no code',
    'src/a.ts(1,1): fatal TS1234: unknown category',
    '  src/a.ts(1,1): error TS2322: indented with nothing open',
    'npm error Lifecycle script `typecheck` failed with error:',
    '::error file=src/a.ts,line=1,col=1::Type error',
    '',
  ].join('\n');
  assert.deepEqual(parse(log), []);
});

test('drops exact duplicates but keeps the same error at another place', () => {
  const line = "src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.";
  const other = "src/a.ts(9,7): error TS2322: Type 'string' is not assignable to type 'number'.";
  assert.equal(parse([line, line, other, `##[error]${line}`].join('\n')).length, 2);
});

test('removes control and invisible characters from paths and messages', () => {
  const log = "src/a\u202e.ts(1,2): error TS2322: Bad\u0007 \u200btype\u001b]8;;x\u0007.";
  const [diagnostic] = parse(log);
  assert.equal(diagnostic?.file, 'src/a.ts');
  assert.equal(diagnostic?.message, 'Bad type]8;;x.');
});

test('cuts very long message chains', () => {
  const chain = Array.from({ length: 5000 }, (_, i) => `  Type 'T${i}' is not assignable to type 'U${i}'.`);
  const [diagnostic] = parse(["src/a.ts(1,1): error TS2322: Type 'A' is not assignable to type 'B'.", ...chain].join('\n'));
  assert.ok(diagnostic);
  assert.ok(diagnostic.message.length <= MAX_TSC_MESSAGE_LENGTH);
  assert.ok(diagnostic.message.endsWith('…'));
});

test('stops at the diagnostic cap and says so', () => {
  const lines = Array.from({ length: MAX_TSC_DIAGNOSTICS + 5 }, (_, i) => `src/a.ts(${i + 1},1): error TS2304: Cannot find name 'x'.`);
  const result = parseTscLog(lines.join('\n'));
  assert.ok(result.ok);
  assert.equal(result.value.diagnostics.length, MAX_TSC_DIAGNOSTICS);
  assert.equal(result.value.truncated, true);
});

test('refuses a log over the size limit without reading it', () => {
  const result = parseTscLog('x'.repeat(MAX_TSC_LOG_LENGTH + 1));
  assert.equal(result.ok, false);
  assert.equal(parseTscLog(42 as unknown as string).ok, false);
});

test('stays linear on hostile lines', () => {
  const hostile = [
    `${'('.repeat(60_000)}1,1`,
    `a${'(1,1'.repeat(15_000)}`,
    `${'a:1:1 - '.repeat(8_000)}`,
    `${'x y: '.repeat(12_000)}`,
    `${'\u001b['.repeat(30_000)}`,
  ];
  const started = performance.now();
  for (let i = 0; i < 20; i += 1) parse(hostile.join('\n'));
  assert.ok(performance.now() - started < 2000, 'hostile lines took too long');
});
