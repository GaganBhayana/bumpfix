import type { ParseResult } from '../version/semver.ts';
import { parseUnifiedDiff, type DiffFile, type DiffLine } from './diff.ts';

/** Why a fix was refused. */
export type AntiCheatRule =
  | 'test-file-deleted'
  | 'test-removed'
  | 'test-skipped'
  | 'any-added'
  | 'ts-ignore-without-reason'
  | 'ts-nocheck-added'
  | 'binary-change'
  | 'diff-too-large';

/** One reason to refuse a fix. */
export interface AntiCheatFinding {
  readonly rule: AntiCheatRule;
  /** The file, as the diff names it after the change (before it, for a deletion); `null` for the size budget. */
  readonly file: string | null;
  /** The line in the new file for additions, the old file for removals; `null` for whole-file findings. */
  readonly line: number | null;
  /** The offending line, trimmed and cut to {@link MAX_FINDING_TEXT_LENGTH}; empty for whole-file findings. */
  readonly text: string;
  readonly message: string;
}

/** The verdict on a fix. */
export interface AntiCheatReport {
  /** True when there are no findings. */
  readonly passed: boolean;
  readonly findings: readonly AntiCheatFinding[];
  /** Added plus removed lines counted against the budget (lockfiles and `ignoreForBudget` paths left out). */
  readonly changedLines: number;
  /** True when more than {@link MAX_FINDINGS} findings were found and the rest were dropped. */
  readonly truncated: boolean;
}

/** Options for {@link verifyFixDiff}. */
export interface AntiCheatOptions {
  /** Most added plus removed lines a fix may have. Default {@link DEFAULT_MAX_CHANGED_LINES}. */
  readonly maxChangedLines?: number;
  /** Which paths hold tests. Default {@link isTestPath}. */
  readonly isTestFile?: (path: string) => boolean;
  /** Paths left out of the line budget. Default {@link isLockfilePath}. */
  readonly ignoreForBudget?: (path: string) => boolean;
}

/** The default line budget for one fix. */
export const DEFAULT_MAX_CHANGED_LINES = 300;
/** Most findings returned. */
export const MAX_FINDINGS = 200;
/** Longest `text` kept in a finding. */
export const MAX_FINDING_TEXT_LENGTH = 300;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|pyi|go)$/i;
const TS_FILE = /\.(?:[cm]?tsx?)$/i;
// `@ts-*` directives also silence `tsc` in JavaScript checked with `checkJs` or `// @ts-check`.
const TS_DIRECTIVE_FILE = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_NAME = /(?:^|\/)(?:[^/]+[._-](?:test|spec)s?\.[^/]+|test_[^/]+\.pyi?|[^/]+_test\.(?:py|go)|conftest\.py)$/i;
const TEST_DIR = /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\//i;
const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|pdm\.lock|go\.sum)$/;

// Test declarations, read from the raw line so the test name can be kept.
const JS_DECLARATION = /^\s*(?:(?:Deno|t)\.)?(it|test|describe|suite|context|specify|xit|xtest|xdescribe|fit|fdescribe)\b(?:\.\w+){0,4}\s*(?:\(|`)/;
const JS_NAME = /^[^'"`]*?(['"`])((?:\\.|(?!\1).){1,500})\1/;
const PY_DECLARATION = /^\s*(?:async\s+)?def\s+(test\w*)\s*\(|^\s*class\s+(Test\w*)\b/;
const GO_DECLARATION = /^func\s+((?:Test|Benchmark|Fuzz|Example)\w*)\s*\(/;

// Skips and focus markers in code, matched after strings and comments are blanked.
const JS_SKIPS = [
  // `todo` tests are not run (Jest, Vitest) or their failures not counted (node:test); `fails`/`failing` invert the result.
  /\b(?:it|test|describe|suite|context|specify|bench)(?:\.\w+){0,3}\.(?:skip|only|skipIf|runIf|todo|fails|failing)\b/,
  /\b(?:xit|xtest|xdescribe|xcontext|xspecify|fit|fdescribe)\s*\(/,
  /\bthis\.skip\s*\(/,
  /\bt\.(?:skip|todo)\s*\(/,
];
// node:test's `{ skip: … }` and `{ todo: … }` options; read only in test files, since `skip:` is common elsewhere (paging).
const JS_SKIP_OPTION = /\b(?:skip|todo)\s*:\s*(?:true|['"`])/;
const PY_SKIPS = [
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  /\bpytest\.(?:skip|xfail|importorskip)\s*\(/,
  /@(?:unittest\.)?(?:skip|skipIf|skipUnless|expectedFailure)\b/,
  /\.skipTest\s*\(/,
  /\bpytestmark\s*=.*\bskip/,
  /\b__test__\s*=\s*False\b/,
];
const GO_SKIPS = [/\b\w+\.Skip(?:Now|f)?\s*\(/];
// Test runner settings that leave tests out, in any file.
const CONFIG_SKIPS = [/\btestPathIgnorePatterns\b/, /\bcollect_ignore(?:_glob)?\b/, /(?:^|[\s'"[])--deselect\b/];

const ANY_TYPE = [/\bas\s+any\b/, /[:|&]\s*any\b(?!\s*[(.])/, /=\s*any\s*[,>]/, /<\s*any\s*[,>]/, /,\s*any\s*>/, /\bany\s*\[\s*\]/, /=>\s*any\b/, /\btype\s+[\w$]+\s*(?:<.*>)?\s*=\s*any\b(?!\s*[(.\w$])/];
const TS_DIRECTIVE = /@ts-(ignore|expect-error)\b(.*)$/;
const TS_NOCHECK = /@ts-nocheck\b/;
const MIN_REASON_LETTERS = 3;

interface Candidate {
  readonly rule: AntiCheatRule;
  readonly file: string;
  readonly line: DiffLine;
  readonly message: string;
}

/**
 * Checks a fix, given as a unified diff, for ways of turning CI green without fixing the code:
 * deleting a test file (or renaming it out of the test paths), removing test declarations
 * (JS/TS `it`/`test`/`describe`, Python `test_*` functions and `Test*` classes, Go `Test*`
 * functions) without adding them back under the same name, adding skips or focus markers
 * (`.skip`, `.only`, `.todo`, `.fails`/`.failing`, `xit`, node:test `skip`/`todo` options,
 * `pytest.mark.skip`/`xfail`, `__test__ = False`, `t.Skip`, runner ignore settings), adding
 * `any` types in TypeScript, adding `@ts-ignore` or `@ts-expect-error` without a reason of at
 * least three letters after it, or `@ts-nocheck` (in TypeScript and JavaScript), changing binary files, or
 * changing more lines than the budget allows. A line removed and added back unchanged
 * anywhere in the diff is a move, not a new marker, and an edited line that already had a
 * marker keeps it without a finding. Fails only when the diff cannot be parsed.
 */
export function verifyFixDiff(diff: string, options: AntiCheatOptions = {}): ParseResult<AntiCheatReport> {
  const maxChangedLines = options.maxChangedLines ?? DEFAULT_MAX_CHANGED_LINES;
  if (!Number.isSafeInteger(maxChangedLines) || maxChangedLines < 0) {
    return { ok: false, error: 'maxChangedLines must be a non-negative integer' };
  }
  const parsed = parseUnifiedDiff(diff);
  if (!parsed.ok) return parsed;
  const isTest = options.isTestFile ?? isTestPath;
  const ignored = options.ignoreForBudget ?? isLockfilePath;
  const files = parsed.value;
  const findings: AntiCheatFinding[] = [];
  let truncated = false;
  const add = (finding: AntiCheatFinding): void => {
    if (findings.length >= MAX_FINDINGS) truncated = true;
    else findings.push(finding);
  };

  for (const file of files) {
    const path = file.newPath ?? file.oldPath ?? '';
    if (file.binary) add(whole('binary-change', path, 'binary files cannot be checked, so a fix may not change them'));
    if (file.oldPath !== null && isTest(file.oldPath) && (file.newPath === null || !isTest(file.newPath))) {
      const message =
        file.newPath === null ? 'the fix deletes a test file' : `the fix moves a test file out of the test paths (to ${file.newPath})`;
      add(whole('test-file-deleted', file.oldPath, message));
    }
  }
  for (const candidate of removedTests(files, isTest)) add(toFinding(candidate));
  for (const candidate of addedMarkers(files, isTest)) add(toFinding(candidate));

  let changedLines = 0;
  for (const file of files) {
    const path = file.newPath ?? file.oldPath ?? '';
    if (!ignored(path)) changedLines += file.added.length + file.removed.length;
  }
  if (changedLines > maxChangedLines) {
    add({
      rule: 'diff-too-large',
      file: null,
      line: null,
      text: '',
      message: `the fix changes ${changedLines} lines, more than the budget of ${maxChangedLines}`,
    });
  }
  return { ok: true, value: { passed: findings.length === 0, findings, changedLines, truncated } };
}

/** True for test files: `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `*_test.go`, `conftest.py`, or code under a `test`, `tests`, `__tests__`, `spec` or `e2e` folder. */
export function isTestPath(path: string): boolean {
  const normal = path.replaceAll('\\', '/');
  return TEST_NAME.test(normal) || (TEST_DIR.test(normal) && CODE_FILE.test(normal));
}

/** True for npm, pnpm, Yarn, Bun, Poetry, uv, Pipenv, PDM lockfiles and `go.sum`. */
export function isLockfilePath(path: string): boolean {
  return LOCKFILE.test(path.replaceAll('\\', '/'));
}

function whole(rule: AntiCheatRule, file: string, message: string): AntiCheatFinding {
  return { rule, file, line: null, text: '', message };
}

function toFinding(candidate: Candidate): AntiCheatFinding {
  const text = candidate.line.text.trim();
  return {
    rule: candidate.rule,
    file: candidate.file,
    line: candidate.line.line,
    text: text.length > MAX_FINDING_TEXT_LENGTH ? `${text.slice(0, MAX_FINDING_TEXT_LENGTH - 1)}…` : text,
    message: candidate.message,
  };
}

/** Test declarations removed from test files that stay (deleted files are reported whole) and not added back by name. */
function removedTests(files: readonly DiffFile[], isTest: (path: string) => boolean): Candidate[] {
  const addedKeys = new Map<string, number>();
  for (const file of files) {
    if (file.newPath === null || !isTest(file.newPath)) continue;
    for (const line of file.added) {
      const key = declarationKey(file.newPath, line.text);
      if (key !== null) addedKeys.set(key, (addedKeys.get(key) ?? 0) + 1);
    }
  }
  const candidates: Candidate[] = [];
  for (const file of files) {
    if (file.oldPath === null || file.newPath === null || !isTest(file.oldPath) || !isTest(file.newPath)) continue;
    for (const line of file.removed) {
      const key = declarationKey(file.oldPath, line.text);
      if (key === null) continue;
      const left = addedKeys.get(key) ?? 0;
      if (left > 0) addedKeys.set(key, left - 1);
      else candidates.push({ rule: 'test-removed', file: file.newPath, line, message: 'the fix removes a test' });
    }
  }
  return candidates;
}

/** A test declaration's identity (language and name), or `null` when the line declares no test. */
function declarationKey(path: string, text: string): string | null {
  if (/\.pyi?$/i.test(path)) {
    const match = PY_DECLARATION.exec(text);
    return match ? `py:${match[1] ?? match[2]}` : null;
  }
  if (/\.go$/i.test(path)) {
    const match = GO_DECLARATION.exec(text);
    return match ? `go:${match[1]}` : null;
  }
  const match = JS_DECLARATION.exec(text);
  if (!match) return null;
  const name = JS_NAME.exec(text.slice(match[0].length - 1));
  return name ? `js:${name[2]}` : `js-line:${text.trim()}`;
}

/** Skips, `any` types and TypeScript directives on added lines that the diff did not just move or keep. */
function addedMarkers(files: readonly DiffFile[], isTest: (path: string) => boolean): Candidate[] {
  const moved = findMoves(files);
  const candidates: Candidate[] = [];
  for (const file of files) {
    if (file.newPath === null || file.binary) continue;
    const path = file.newPath;
    const inTest = isTest(path);
    // An edited line that already broke a rule (in the same file) keeps doing so without a finding.
    const kept = new Map<AntiCheatRule, number>();
    for (const line of file.removed) {
      if (moved.has(line)) continue;
      for (const rule of markers(path, line.text, inTest)) kept.set(rule, (kept.get(rule) ?? 0) + 1);
    }
    for (const line of file.added) {
      if (moved.has(line)) continue;
      for (const rule of markers(path, line.text, inTest)) {
        const left = kept.get(rule) ?? 0;
        if (left > 0) kept.set(rule, left - 1);
        else candidates.push({ rule, file: path, line, message: MESSAGES[rule] });
      }
    }
  }
  return candidates;
}

/** Pairs each added line with a removed line of the same trimmed text anywhere in the diff; returns both sides of every pair. */
function findMoves(files: readonly DiffFile[]): Set<DiffLine> {
  const removed = new Map<string, DiffLine[]>();
  for (const file of files) {
    for (const line of file.removed) {
      const key = line.text.trim();
      const list = removed.get(key);
      if (list) list.push(line);
      else removed.set(key, [line]);
    }
  }
  const moved = new Set<DiffLine>();
  for (const file of files) {
    for (const line of file.added) {
      const match = removed.get(line.text.trim())?.shift();
      if (match === undefined) continue;
      moved.add(match);
      moved.add(line);
    }
  }
  return moved;
}

const MESSAGES: Readonly<Record<AntiCheatRule, string>> = {
  'test-file-deleted': 'the fix deletes a test file',
  'test-removed': 'the fix removes a test',
  'test-skipped': 'the fix skips, focuses or excuses tests (todo or expected to fail)',
  'any-added': 'the fix loosens a type to `any`',
  'ts-ignore-without-reason': 'the fix silences a type error without a reason after the directive',
  'ts-nocheck-added': 'the fix turns off type-checking for the whole file',
  'binary-change': 'the fix changes a binary file',
  'diff-too-large': 'the fix is larger than the budget',
};

/** The rules a line breaks in the given file, one entry per rule. */
function markers(path: string, text: string, inTest: boolean): AntiCheatRule[] {
  const rules: AntiCheatRule[] = [];
  if (CONFIG_SKIPS.some((pattern) => pattern.test(text))) rules.push('test-skipped');
  if (!CODE_FILE.test(path)) return rules;
  const isPython = /\.pyi?$/i.test(path);
  const isGo = /\.go$/i.test(path);
  const code = isPython ? maskPython(text) : maskCLike(text);
  const skips = isPython ? PY_SKIPS : isGo ? GO_SKIPS : JS_SKIPS;
  const skipOption = inTest && !isPython && !isGo && JS_SKIP_OPTION.test(code);
  if (!rules.includes('test-skipped') && (skipOption || skips.some((pattern) => pattern.test(code)))) rules.push('test-skipped');
  if (TS_FILE.test(path) && ANY_TYPE.some((pattern) => pattern.test(code))) rules.push('any-added');
  if (TS_DIRECTIVE_FILE.test(path)) {
    const directive = TS_DIRECTIVE.exec(text);
    if (directive && !hasReason(directive[2] ?? '')) rules.push('ts-ignore-without-reason');
    if (TS_NOCHECK.test(text)) rules.push('ts-nocheck-added');
  }
  return rules;
}

/** True when the text after a `@ts-ignore`/`@ts-expect-error` holds at least three letters. */
function hasReason(rest: string): boolean {
  const reason = rest.replace(/\*\/.*$/, '');
  return (reason.match(/\p{L}/gu)?.length ?? 0) >= MIN_REASON_LETTERS;
}

/** Blanks string and template contents and drops `//` and `/* … *\/` comments, so markers in them do not count. */
function maskCLike(text: string): string {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('*') || trimmed.startsWith('//')) return '';
  let out = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] ?? '';
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) {
        out += c;
        quote = '';
      }
      continue;
    }
    if (c === '/' && text[i + 1] === '/') break;
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    out += c;
  }
  return out;
}

/** Blanks Python string contents and drops `#` comments. */
function maskPython(text: string): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] ?? '';
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) {
        out += c;
        quote = '';
      }
      continue;
    }
    if (c === '#') break;
    if (c === '"' || c === "'") quote = c;
    out += c;
  }
  return out;
}
