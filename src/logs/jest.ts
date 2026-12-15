import type { ParseResult } from '../version/semver.ts';
import { cleanLogLine } from './clean.ts';

/** The test runner that printed a failure. */
export type TestTool = 'jest' | 'vitest';

/**
 * What failed: an `expect`/`assert` check, a snapshot mismatch, an error thrown by a test,
 * or a whole test file that could not run (import or syntax errors).
 */
export type TestFailureKind = 'assertion' | 'snapshot' | 'error' | 'suite';

/** One failing test (or test file) read from Jest or Vitest output. */
export interface TestFailure {
  readonly tool: TestTool;
  readonly kind: TestFailureKind;
  /**
   * The Jest matcher (`toBe`, `toMatchSnapshot`) when the message names one, else the error
   * class at the start of the message (`TypeError`, `AssertionError`), else `Error`.
   */
  readonly code: string;
  /** The test file, repo-relative where a CI checkout prefix could be removed. */
  readonly testFile: string | null;
  /** Describe-block and test titles, outermost first; empty for a `suite` failure. */
  readonly titles: readonly string[];
  /** `titles` joined with ` › `, or `null` for a `suite` failure. */
  readonly test: string | null;
  /** The error message with its expected/received diff; no code frame or stack. */
  readonly message: string;
  /**
   * The first stack frame inside the repository (not `node_modules` or Node internals), so it
   * may be a source file rather than the test. With no such frame: the test file, with `line`
   * and `col` set to `null`.
   */
  readonly file: string | null;
  readonly line: number | null;
  readonly col: number | null;
}

/** What a log holds. `truncated` is true when failures past the cap were dropped. */
export interface TestLog {
  readonly failures: readonly TestFailure[];
  readonly truncated: boolean;
}

/** Options for {@link parseJestLog}. */
export interface JestLogOptions {
  /** An absolute checkout directory to strip from paths, besides the GitHub runner ones. */
  readonly rootDir?: string;
}

/** Longest log accepted, in UTF-16 units; pass the failing step's output, not a whole run. */
export const MAX_TEST_LOG_LENGTH = 16 * 1024 * 1024;
/** Most failures kept from one log. */
export const MAX_TEST_FAILURES = 1000;
/** Longest message kept; longer messages are cut and end in `…`. */
export const MAX_TEST_MESSAGE_LENGTH = 4096;
const MAX_PATH_LENGTH = 4096;
const MAX_TITLES = 32;

// Every pattern is anchored at the start, and none has nested or adjacent unbounded
// repetition, so each runs in time linear in the (already capped) line length.
const STATUS = /^\s{0,2}(FAIL|PASS)\s{1,4}(\S.*)$/;
// `(5.21 s)`, and with `--logHeapUsage` `(5.21 s, 312 MB heap size)` or `(312 MB heap size)`.
const JEST_DETAIL = /\s\((?:\d{1,7}(?:\.\d{1,3})? ?m?s(?:, \d{1,9} MB heap size)?|\d{1,9} MB heap size)\)$/;
const JEST_TITLE = /^\s{0,4}● (.+)$/;
const JEST_SNAPSHOT_FOOTER = /^\s*› \d{1,7} snapshots? /;
const JEST_SUMMARY = /^(?:Test Suites|Snapshots|Tests): /;
const VITEST_SUMMARY = /^\s*Test Files\s/;
const VITEST_PROJECT = /^\|[^|]{1,200}\| /;
const VITEST_SEPARATOR = /^⎯+(?:\[\d{1,7}\/\d{1,7}\]⎯*)?$/;
const CODE_FRAME = /^\s*(?:>\s*)?\d{1,7} ?\|/;
const CARET = /^\s*\|\s*\^+$/;
const MESSAGE_END = /^(?:This error originated in|Serialized Error:|The latest test that might've caused)/;
const LOCATION = /^(.*):(\d{1,7}):(\d{1,7})$/;
const NO_LOCATION = /^(?:<anonymous>|native|index \d{1,7})$/; // V8 frames with no file
const MATCHER = /^expect\(.{0,200}?\)(?:\.(?:not|resolves|rejects))*\.(to[A-Za-z]{1,40})\(/;
const ERROR_NAME = /^([A-Z][\w$]{0,60}?(?:Error|Exception))\b/;
const CHECKOUT = [
  /^\/home\/runner\/work\/[^/]+\/[^/]+\//,
  /^\/Users\/runner\/work\/[^/]+\/[^/]+\//,
  /^\/__w\/[^/]+\/[^/]+\//,
  /^[A-Za-z]:\\a\\[^\\]+\\[^\\]+\\/,
];

/**
 * Extracts failing tests from Jest and Vitest CI output. Jest: each `● Suite › test` block
 * under a `FAIL path` line, including `Test suite failed to run`; `● Console` blocks are
 * skipped. Vitest: each `FAIL  path > suite > test` header in the `Failed Tests` and `Failed
 * Suites` sections (headers sharing one error each get it). For each failure it keeps the
 * message with its diff (not the code frame or stack), and the first in-repo frame of Jest
 * `at fn (path:line:col)` or Vitest `❯ fn path:line:col` lines. Lines may carry GitHub
 * Actions timestamps, `##[error]` prefixes and colour codes. Exact duplicates (such as
 * Jest's "Summary of all failing tests") are dropped and order is kept. Parsing is linear in
 * the log size. Fails only for a log over {@link MAX_TEST_LOG_LENGTH} characters.
 */
export function parseJestLog(text: string, options: JestLogOptions = {}): ParseResult<TestLog> {
  if (typeof text !== 'string') return { ok: false, error: 'the log must be a string' };
  if (text.length > MAX_TEST_LOG_LENGTH) {
    return { ok: false, error: `the log is longer than ${MAX_TEST_LOG_LENGTH} characters; pass the failing step's output` };
  }
  const root = rootPrefix(options.rootDir);
  const failures: TestFailure[] = [];
  const seen = new Set<string>();
  let truncated = false;
  let block: Block | null = null;
  let jestFile: string | null | undefined; // undefined: not inside a Jest FAIL section
  let vitest: 'tests' | 'suites' | 'other' | null = null;

  const flush = (): void => {
    if (block && !block.ignore) {
      for (const head of block.heads) {
        const failure = toFailure(block, head);
        const key = JSON.stringify(failure);
        if (seen.has(key)) continue;
        if (failures.length >= MAX_TEST_FAILURES) {
          truncated = true;
          break;
        }
        seen.add(key);
        failures.push(failure);
      }
    }
    block = null;
  };

  for (const raw of text.split('\n')) {
    if (truncated) break;
    const line = cleanLogLine(raw);
    if (line.startsWith('⎯') && line.endsWith('⎯')) {
      flush();
      if (!VITEST_SEPARATOR.test(line)) vitest = bannerSection(line);
      continue;
    }
    if (VITEST_SUMMARY.test(line)) {
      flush();
      vitest = null;
      continue;
    }
    if (JEST_SUMMARY.test(line)) {
      flush();
      jestFile = undefined;
      continue;
    }
    if (line === 'Summary of all failing tests') {
      flush();
      continue;
    }
    const status = STATUS.exec(line);
    if (status) {
      const rest = status[2]!;
      if (vitest === 'other') continue;
      if (vitest === 'tests' || vitest === 'suites' || (status[1] === 'FAIL' && rest.includes(' > '))) {
        if (status[1] !== 'FAIL') continue;
        const head = vitestHead(rest, root);
        const open = block as Block | null;
        if (open && open.tool === 'vitest' && !open.started) open.heads.push(head);
        else {
          flush();
          block = newBlock('vitest', [head]);
        }
        jestFile = undefined;
        continue;
      }
      flush();
      jestFile = status[1] === 'FAIL' ? jestPath(rest, root) : undefined;
      continue;
    }
    if (vitest === null && jestFile !== undefined) {
      const title = JEST_TITLE.exec(line);
      if (title) {
        flush();
        const name = title[1]!.trim();
        block = newBlock('jest', [jestHead(jestFile, name)]);
        block.ignore = name === 'Console';
        continue;
      }
      if (JEST_SNAPSHOT_FOOTER.test(line)) {
        flush();
        continue;
      }
    }
    if (block) addLine(block, line, root);
  }
  flush();
  return { ok: true, value: { failures, truncated } };
}

interface Head {
  readonly testFile: string | null;
  readonly titles: readonly string[];
  readonly suite: boolean;
}

interface Frame {
  readonly file: string;
  readonly line: number;
  readonly col: number;
}

interface Block {
  readonly tool: TestTool;
  readonly heads: Head[];
  readonly message: string[];
  messageLength: number;
  inMessage: boolean;
  started: boolean;
  ignore: boolean;
  frame: Frame | null;
}

function newBlock(tool: TestTool, heads: Head[]): Block {
  return { tool, heads, message: [], messageLength: 0, inMessage: true, started: false, ignore: false, frame: null };
}

function addLine(block: Block, line: string, root: string | null): void {
  if (block.ignore) return;
  if (!block.started && line.trim() === '') return;
  block.started = true;
  const frame = readFrame(line, block.tool, root);
  if (frame !== undefined) {
    block.inMessage = false;
    if (!block.frame && frame && inRepo(frame.file)) block.frame = frame;
    return;
  }
  if (!block.inMessage) return;
  if (CODE_FRAME.test(line) || CARET.test(line) || MESSAGE_END.test(line.trim())) {
    block.inMessage = false;
    return;
  }
  if (block.messageLength <= MAX_TEST_MESSAGE_LENGTH) block.message.push(line);
  block.messageLength += line.trimStart().length + 1; // never more than the line adds after dedent
}

// undefined: not a stack frame line; null: a frame with no usable location.
function readFrame(line: string, tool: TestTool, root: string | null): Frame | null | undefined {
  const t = line.trim();
  if (tool === 'jest') {
    if (!t.startsWith('at ')) return undefined;
    const s = t.slice(3);
    let loc = s;
    if (s.endsWith(')')) {
      const open = s.indexOf(' (');
      if (open >= 0) loc = s.slice(open + 2, -1);
      else if (s.startsWith('(')) loc = s.slice(1, -1);
    }
    const frame = parseLocation(loc, root);
    if (frame) return frame;
    // `at new Promise (<anonymous>)` is a frame; `at least one item (got 0)` in a message is not.
    return NO_LOCATION.test(loc) ? null : undefined;
  }
  if (!t.startsWith('❯ ')) return undefined;
  return parseLocation(vitestLocation(t.slice(2).trim()), root);
}

// Vitest prints `❯ [method ]path:line:col`, and the method may hold spaces (`new Foo`, `async run`).
// The path starts at the first word with a separator or a colon, so `src/my dir/a.ts` stays whole.
function vitestLocation(text: string): string {
  let start = 0;
  while (start < text.length) {
    const space = text.indexOf(' ', start);
    const end = space < 0 ? text.length : space;
    if (/[/\\:]/.test(text.slice(start, end))) return text.slice(start);
    start = end + 1;
  }
  return text;
}

function parseLocation(loc: string, root: string | null): Frame | null {
  const m = LOCATION.exec(loc);
  if (!m) return null;
  const file = repoPath(m[1]!, root);
  const line = Number(m[2]);
  const col = Number(m[3]);
  if (file === null || line < 1) return null;
  return { file, line, col: Math.max(col, 1) };
}

function inRepo(file: string): boolean {
  return !(
    file.startsWith('node:') ||
    file.startsWith('internal/') ||
    file.includes('node_modules/') ||
    file.includes('node_modules\\') ||
    file.includes('<anonymous>')
  );
}

function rootPrefix(rootDir: string | undefined): string | null {
  if (typeof rootDir !== 'string' || rootDir.length < 2) return null;
  return /[/\\]$/.test(rootDir) ? rootDir : `${rootDir}${rootDir.includes('\\') ? '\\' : '/'}`;
}

function repoPath(raw: string, root: string | null): string | null {
  let path = raw.trim();
  if (path.startsWith('file:///')) path = /^file:\/\/\/[A-Za-z]:/.test(path) ? path.slice(8) : path.slice(7);
  else if (path.startsWith('file://')) path = path.slice(7);
  if (root && path.startsWith(root)) path = path.slice(root.length);
  for (const prefix of CHECKOUT) {
    const m = prefix.exec(path);
    if (m) {
      path = path.slice(m[0].length);
      break;
    }
  }
  return path.length === 0 || path.length > MAX_PATH_LENGTH ? null : path;
}

function jestPath(rest: string, root: string | null): string | null {
  let path = rest.replace(JEST_DETAIL, '');
  const badge = path.lastIndexOf('  '); // `FAIL  web  src/a.test.ts` with a project badge
  if (badge >= 0) path = path.slice(badge + 2);
  return repoPath(path, root);
}

function jestHead(testFile: string | null, title: string): Head {
  if (title === 'Test suite failed to run') return { testFile, titles: [], suite: true };
  return { testFile, titles: splitTitles(title, ' › '), suite: false };
}

function vitestHead(rest: string, root: string | null): Head {
  let text = rest.trim().replace(VITEST_PROJECT, '');
  const bracket = text.indexOf(' [ ');
  if (bracket > 0 && text.endsWith(' ]')) text = text.slice(0, bracket); // `FAIL  a.test.ts [ a.test.ts ]`
  const cut = text.indexOf(' > ');
  const testFile = repoPath(cut < 0 ? text : text.slice(0, cut), root);
  const titles = cut < 0 ? [] : splitTitles(text.slice(cut + 3), ' > ');
  return { testFile, titles, suite: titles.length === 0 };
}

function splitTitles(text: string, separator: string): string[] {
  return text
    .split(separator, MAX_TITLES)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function bannerSection(line: string): 'tests' | 'suites' | 'other' {
  let start = 0;
  let end = line.length;
  while (start < end && line[start] === '⎯') start += 1;
  while (end > start && line[end - 1] === '⎯') end -= 1;
  const title = line.slice(start, end).trim();
  if (title.startsWith('Failed Tests')) return 'tests';
  if (title.startsWith('Failed Suites')) return 'suites';
  return 'other';
}

function toFailure(block: Block, head: Head): TestFailure {
  const message = finishMessage(block.message);
  const newline = message.indexOf('\n');
  const first = newline < 0 ? message : message.slice(0, newline);
  const matcher = MATCHER.exec(first)?.[1];
  const name = ERROR_NAME.exec(first)?.[1];
  const snapshot = matcher?.includes('Snapshot') === true || (first.includes('Snapshot') && first.includes('mismatched'));
  const kind: TestFailureKind = head.suite
    ? 'suite'
    : snapshot
      ? 'snapshot'
      : matcher !== undefined || name === 'AssertionError' || name === 'JestAssertionError'
        ? 'assertion'
        : 'error';
  const where = block.frame ?? { file: head.testFile, line: null, col: null };
  return {
    tool: block.tool,
    kind,
    code: matcher ?? name ?? 'Error',
    testFile: head.testFile,
    titles: head.titles,
    test: head.suite ? null : head.titles.join(' › '),
    message,
    file: where.file,
    line: where.line,
    col: where.col,
  };
}

function finishMessage(lines: readonly string[]): string {
  let indent = Infinity;
  for (const line of lines) {
    if (line.trim() === '') continue;
    indent = Math.min(indent, line.length - line.trimStart().length);
  }
  const out: string[] = [];
  for (const line of lines) {
    const text = line.trim() === '' ? '' : line.slice(indent);
    if (text === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(text);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  const message = out.join('\n');
  return message.length > MAX_TEST_MESSAGE_LENGTH ? `${message.slice(0, MAX_TEST_MESSAGE_LENGTH - 1)}…` : message;
}
