import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_DIFF_LENGTH, parseUnifiedDiff, type DiffFile } from './diff.ts';

function parse(text: string): readonly DiffFile[] {
  const result = parseUnifiedDiff(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

test('reads a git diff with line numbers on both sides', () => {
  const files = parse(
    [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -10,3 +10,3 @@ export function app() {',
      ' const a = 1;',
      '-const b = cookies().get("x");',
      '+const b = (await cookies()).get("x");',
      ' return a;',
      '@@ -20 +20,2 @@',
      ' end();',
      '+done();',
      '',
    ].join('\n'),
  );
  assert.deepEqual(files, [
    {
      oldPath: 'src/app.ts',
      newPath: 'src/app.ts',
      binary: false,
      added: [
        { line: 11, text: 'const b = (await cookies()).get("x");' },
        { line: 21, text: 'done();' },
      ],
      removed: [{ line: 11, text: 'const b = cookies().get("x");' }],
    },
  ]);
});

test('reads new, deleted, renamed and binary files', () => {
  const files = parse(
    [
      'diff --git a/new.ts b/new.ts',
      'new file mode 100644',
      'index 0000000..1111111',
      '--- /dev/null',
      '+++ b/new.ts',
      '@@ -0,0 +1 @@',
      '+export {};',
      'diff --git a/old.test.ts b/old.test.ts',
      'deleted file mode 100644',
      'diff --git a/a b.ts b/c d.ts',
      'similarity index 100%',
      'rename from a b.ts',
      'rename to c d.ts',
      'diff --git a/logo.png b/logo.png',
      'index 1111111..2222222 100644',
      'Binary files a/logo.png and b/logo.png differ',
    ].join('\n'),
  );
  assert.deepEqual(
    files.map((f) => [f.oldPath, f.newPath, f.binary, f.added.length]),
    [
      [null, 'new.ts', false, 1],
      ['old.test.ts', null, false, 0],
      ['a b.ts', 'c d.ts', false, 0],
      ['logo.png', 'logo.png', true, 0],
    ],
  );
});

test('reads quoted paths, diff -u headers, CRLF and no-newline markers', () => {
  const files = parse(
    [
      'Subject: [PATCH] fix',
      '---',
      ' 1 file changed',
      'diff --git "a/sp\\303\\251c \\"x\\".ts" "b/sp\\303\\251c \\"x\\".ts"',
      '--- "a/sp\\303\\251c \\"x\\".ts"',
      '+++ "b/sp\\303\\251c \\"x\\".ts"',
      '@@ -1 +1 @@',
      '-a\r',
      '\\ No newline at end of file',
      '+b\r',
      '\\ No newline at end of file',
      '--- lib/x.py\t2026-12-18 10:00:00',
      '+++ lib/x.py\t2026-12-18 10:05:00',
      '@@ -1,3 +1,3 @@',
      ' one',
      '',
      '-two',
      '+three',
    ].join('\n'),
  );
  assert.equal(files.length, 2);
  assert.equal(files[0]?.newPath, 'spéc "x".ts');
  assert.deepEqual(files[0]?.removed, [{ line: 1, text: 'a' }]);
  assert.deepEqual(files[0]?.added, [{ line: 1, text: 'b' }]);
  assert.equal(files[1]?.oldPath, 'lib/x.py');
  assert.deepEqual(files[1]?.added, [{ line: 3, text: 'three' }]);
});

test('lines that look like headers inside a hunk stay content', () => {
  const files = parse(['--- a/notes.md', '+++ b/notes.md', '@@ -1,2 +1,2 @@', '--- a/old', '+++ b/new', ' same', ''].join('\n'));
  assert.equal(files.length, 1);
  assert.deepEqual(files[0]?.removed, [{ line: 1, text: '-- a/old' }]);
  assert.deepEqual(files[0]?.added, [{ line: 1, text: '++ b/new' }]);
});

test('fails on a hunk that does not match its counts, on no files and on oversized input', () => {
  const short = parseUnifiedDiff(['--- a/x', '+++ b/x', '@@ -1,3 +1,3 @@', ' a', ''].join('\n'));
  assert.equal(short.ok, false);
  const wrong = parseUnifiedDiff(['--- a/x', '+++ b/x', '@@ -1 +1 @@', '+a', '+b', 'oops'].join('\n'));
  assert.equal(wrong.ok, false);
  assert.deepEqual(parseUnifiedDiff('just text\n'), { ok: false, error: 'the diff has no file headers' });
  assert.equal(parseUnifiedDiff('x'.repeat(MAX_DIFF_LENGTH + 1)).ok, false);
  assert.equal(parseUnifiedDiff(42 as unknown as string).ok, false);
});
