import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import {
  MAX_REPORT_ROWS,
  REPORT_MARKER,
  isFixed,
  renderCommitMessage,
  renderPrComment,
  type FixReport,
  type ReportDiagnostic,
} from './report.ts';
import { verifyFixDiff } from './verify/anticheat.ts';

const SNAPSHOTS = new URL('../test/fixtures/report/', import.meta.url);

/** Compares `actual` with a stored snapshot; `UPDATE_SNAPSHOTS=1` rewrites it. */
function snapshot(name: string, actual: string): void {
  const file = new URL(name, SNAPSHOTS);
  if (process.env.UPDATE_SNAPSHOTS === '1') {
    mkdirSync(SNAPSHOTS, { recursive: true });
    writeFileSync(file, actual);
  }
  assert.equal(actual, readFileSync(file, 'utf8'));
}

const tsc = (file: string, line: number, code: string, message: string): ReportDiagnostic => ({
  tool: 'tsc',
  code,
  message,
  file,
  line,
});

const fixedReport: FixReport = {
  bumps: [{ name: 'next', from: '14.2.3', to: '15.0.0', kind: 'major', section: 'dependencies' }],
  before: [
    tsc('app/page.tsx', 4, 'TS2339', "Property 'get' does not exist on type 'Promise<ReadonlyRequestCookies>'."),
    tsc('app/layout.tsx', 9, 'TS2339', "Property 'get' does not exist on type 'Promise<ReadonlyHeaders>'."),
  ],
  after: [],
  steps: [
    {
      kind: 'recipe',
      name: 'next-14-to-15-async-request-apis',
      detail: 'Next.js 15: await cookies(), headers() and draftMode()',
      outcome: 'applied',
    },
  ],
  checks: [
    { name: 'build', command: 'npm run build --if-present', passed: true },
    { name: 'typecheck', command: 'npx tsc --noEmit', passed: true },
    { name: 'test', command: 'npm test', passed: true },
  ],
};

const diff = [
  'diff --git a/src/a.test.ts b/src/a.test.ts',
  '--- a/src/a.test.ts',
  '+++ b/src/a.test.ts',
  '@@ -1,1 +1,1 @@',
  "-it('works', () => {});",
  "+it.skip('works', () => {});",
  '',
].join('\n');
const antiCheat = verifyFixDiff(diff);
assert.ok(antiCheat.ok);

const failedReport: FixReport = {
  bumps: [
    { name: 'jest', from: '^29.7.0', to: '^30.0.0', kind: 'major' },
    { name: '@types/jest', from: '^29.5.0', to: null, kind: 'removed' },
  ],
  before: [
    { tool: 'jest', code: 'TypeError', message: 'expect(...).toBeCalled is not a function', file: 'src/a.test.ts', line: 3 },
  ],
  after: [
    { tool: 'jest', code: 'TypeError', message: 'expect(...).toBeCalled is not a function', file: 'src/a.test.ts', line: 3 },
  ],
  steps: [
    { kind: 'recipe', name: 'jest-29-to-30-removed-matcher-aliases', outcome: 'failed' },
    { kind: 'agent', name: 'agent', detail: 'skipped a test', outcome: 'refused' },
  ],
  checks: [{ name: 'test', command: 'npm test', passed: false }],
  antiCheat: antiCheat.value,
};

test('a fixed upgrade renders the commit message and comment snapshots', () => {
  assert.equal(isFixed(fixedReport), true);
  snapshot('fixed-commit.txt', renderCommitMessage(fixedReport));
  snapshot('fixed-comment.md', renderPrComment(fixedReport));
});

test('a failed fix renders the remaining diagnostics, refused step and anti-cheat findings', () => {
  assert.equal(isFixed(failedReport), false);
  snapshot('failed-commit.txt', renderCommitMessage(failedReport));
  snapshot('failed-comment.md', renderPrComment(failedReport));
});

test('nothing tried and no checks run is not fixed and says so', () => {
  const empty: FixReport = { bumps: [], before: [], after: [], steps: [], checks: [] };
  assert.equal(isFixed(empty), false);
  const comment = renderPrComment(empty);
  assert.ok(comment.startsWith(`${REPORT_MARKER}\n## BumpFix: upgrade not fixed`));
  assert.match(comment, /No fix step was tried\./);
  assert.match(comment, /No checks were run\./);
  assert.match(renderCommitMessage(empty), /^fix\(deps\): fix the build after upgrading dependencies\n/);
});

test('untrusted text cannot add Markdown, HTML, mentions, table cells or hidden characters', () => {
  const evil = '@admin <img src=x> [x](https://e.test) | cell ``code`` \u202edlrow\u0007\nnext line';
  const report: FixReport = {
    bumps: [{ name: evil, from: '1.0.0', to: '2.0.0', kind: 'major' }],
    before: [{ tool: 'tsc', code: 'TS1', message: evil, file: 'a.ts', line: 1 }],
    after: [],
    steps: [{ kind: 'codemod', name: evil, outcome: 'failed' }],
    checks: [{ name: evil, command: evil, passed: false }],
  };
  const comment = renderPrComment(report);
  assert.doesNotMatch(comment, /[\u202e\u0007]/);
  const flat = '@admin <img src=x> [x](https://e.test) | cell ``code`` dlrow next line';
  const span = '```' + flat + '```';
  const cell = span.replace('|', '\\|');
  // Each of the five places the text appears holds it only as a whole code span.
  const outside = comment.split(cell).join('').split(span).join('');
  assert.doesNotMatch(outside, /@admin|<img/);
  assert.equal(comment.split(cell).length - 1, 3); // package, check name, command cells
  assert.equal(comment.split(span).length - 1, 2); // diagnostic message, step name
  const message = renderCommitMessage(report);
  assert.doesNotMatch(message, /[\u202e\u0007]/);
  assert.ok(message.split('\n')[0]!.length <= 72);
});

test('long lists are capped with a count of the rest', () => {
  const many = Array.from({ length: MAX_REPORT_ROWS + 5 }, (_, i) => tsc(`f${i}.ts`, i + 1, 'TS2322', `error ${i}`));
  const bumps = Array.from({ length: MAX_REPORT_ROWS + 2 }, (_, i) => ({ name: `pkg-${i}`, from: '1.0.0', to: '2.0.0', kind: 'major' }));
  const report: FixReport = { bumps, before: many, after: many, steps: [], checks: [] };
  const comment = renderPrComment(report);
  assert.match(comment, /\| `tsc` \| 25 \| 25 \|/);
  assert.equal((comment.match(/- and 5 more/g) ?? []).length, 2);
  assert.match(comment, /\| and 2 more \| \| \| \|/);
  assert.doesNotMatch(comment, /f24\.ts/);
  const message = renderCommitMessage(report);
  assert.match(message, /^fix\(deps\): fix the build after upgrading 22 packages\n/);
  assert.match(message, /- and 2 more/);
  assert.match(message, /Diagnostics: 25 before, 25 after\./);
});

test('a backslash before a pipe cannot end a table cell or its code span', () => {
  const cellsOf = (row: string): string[] => {
    // GFM splits a row at every pipe not preceded by an odd run of backslashes.
    const cells: string[] = [];
    let cell = '';
    for (let i = 0; i < row.length; i++) {
      if (row[i] === '\\') {
        cell += row.slice(i, i + 2);
        i++;
      } else if (row[i] === '|') {
        cells.push(cell);
        cell = '';
      } else cell += row[i];
    }
    return [...cells, cell].slice(1, -1).map((c) => c.trim());
  };
  for (const to of ['x\\|[l](https://e.test)', 'x\\\\|y', 'x\\\\\\|y', 'a|b']) {
    const report: FixReport = { bumps: [{ name: 'p', from: '1', to, kind: 'major' }], before: [], after: [], steps: [], checks: [] };
    const row = renderPrComment(report).split('\n').find((l) => l.startsWith('| `p`'))!;
    const cells = cellsOf(row);
    assert.equal(cells.length, 4, row);
    assert.match(cells[2]!, /^`[^`]*`$/);
  }
});

test('long step, check and anti-cheat lists are counted too', () => {
  const steps = Array.from({ length: MAX_REPORT_ROWS + 3 }, (_, i) => ({ kind: 'recipe' as const, name: `r${i}`, outcome: 'failed' as const }));
  const checks = Array.from({ length: MAX_REPORT_ROWS + 4 }, (_, i) => ({ name: `c${i}`, command: 'npm test', passed: false }));
  const findings = Array.from({ length: MAX_REPORT_ROWS + 6 }, (_, i) => ({ rule: 'test-skipped', file: `f${i}.ts`, line: 1, message: 'm' }));
  const antiCheat = { passed: false, findings, changedLines: 1, truncated: false } as unknown as NonNullable<FixReport['antiCheat']>;
  const report: FixReport = { bumps: [], before: [], after: [], steps, checks, antiCheat };
  const comment = renderPrComment(report);
  assert.match(comment, /\nand 3 more\n/);
  assert.match(comment, /\| and 4 more \| \| \|/);
  assert.match(comment, /- and 6 more/);
  const message = renderCommitMessage(report);
  assert.match(message, /- and 3 more\n\nChecks:/);
  assert.match(message, /- and 4 more\n\nAutomated/);
});

test('a fix refused by anti-cheat is not fixed, even with passing checks', () => {
  const report: FixReport = { ...fixedReport, antiCheat: antiCheat.value };
  assert.equal(antiCheat.value.passed, false);
  assert.equal(isFixed(report), false);
  assert.match(renderPrComment(report), /^## BumpFix: upgrade not fixed$/m);
  assert.equal(isFixed({ ...fixedReport, antiCheat: { ...antiCheat.value, passed: true, findings: [] } }), true);
});

test('very long untrusted text is cut to one short line', () => {
  const report: FixReport = {
    bumps: [{ name: 'a', from: '1.0.0', to: '2.0.0', kind: 'major' }],
    before: [tsc('a.ts', 1, 'TS1', 'x'.repeat(10_000))],
    after: [],
    steps: [],
    checks: [],
  };
  const line = renderPrComment(report).split('\n').find((l) => l.includes('xxxx'))!;
  assert.ok(line.length < 300);
  assert.ok(line.includes('…'));
});
