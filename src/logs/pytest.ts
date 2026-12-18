import type { ParseResult } from '../version/semver.ts';
import { cleanLogLine } from './clean.ts';
import { repoPath, rootPrefix } from './paths.ts';

/** What printed a failure: a pytest run, or a plain Python traceback outside one. */
export type PythonTool = 'pytest' | 'python';

/**
 * What failed: an `assert` (or `pytest.fail`, `pytest.raises` with nothing raised), any other
 * exception in a test, fixture or plain traceback, or a test module or `conftest.py` that
 * could not be imported or collected (the pytest `ERROR collecting` case).
 */
export type PytestFailureKind = 'assertion' | 'error' | 'suite';

/** One failing test, test module or plain traceback read from pytest or Python output. */
export interface PytestFailure {
  readonly tool: PythonTool;
  readonly kind: PytestFailureKind;
  /**
   * The exception class as printed (`ModuleNotFoundError`, `pydantic.errors.PydanticImportError`),
   * `AssertionError` for pytest's `assert …` lines, or `Exception` when the log names none.
   */
  readonly code: string;
  /**
   * The test module or `conftest.py`, from the summary line or `ERROR collecting` header (else
   * the test's first frame), repo-relative where a CI checkout prefix could be removed.
   */
  readonly testFile: string | null;
  /**
   * The node id after the file (`TestAuth::test_decode[a::b]`), so `${testFile}::${test}` is
   * the pytest node id; `null` for a `suite` failure or a plain traceback.
   */
  readonly test: string | null;
  /**
   * The exception text: pytest's `E` lines, or a native traceback's exception line with its
   * indented continuation; the summary line's text when the log holds nothing else. A
   * `SyntaxError`'s own `File "…", line N` frame, source and caret are left out (see `file`).
   */
  readonly message: string;
  /**
   * The innermost traceback frame inside the repository (not `site-packages`, the Python
   * install or `<frozen …>`), so it may be a source file rather than the test; for a
   * `SyntaxError` or `IndentationError`, the file that failed to compile. With no such
   * frame: the test file, with `line` set to `null`. Python prints no columns.
   */
  readonly file: string | null;
  readonly line: number | null;
}

/** What a log holds. `truncated` is true when failures past the cap were dropped. */
export interface PytestLog {
  readonly failures: readonly PytestFailure[];
  readonly truncated: boolean;
}

/** Options for {@link parsePytestLog}. */
export interface PytestLogOptions {
  /** An absolute checkout directory to strip from paths, besides the GitHub runner ones. */
  readonly rootDir?: string;
}

/** Longest log accepted, in UTF-16 units; pass the failing step's output, not a whole run. */
export const MAX_PYTEST_LOG_LENGTH = 16 * 1024 * 1024;
/** Most failures kept from one log. */
export const MAX_PYTEST_FAILURES = 1000;
/** Longest message kept; longer messages are cut and end in `…`. */
export const MAX_PYTEST_MESSAGE_LENGTH = 4096;

// No pattern has nested or adjacent unbounded repetition, and the two unanchored ones start
// at a fixed text or separator, so each runs in time linear in the (already capped) line
// length. Separator lines, locations and native frames are read by hand for the same reason.
const STATS = / in \d{1,9}(?:\.\d{1,9})?s\b/; // `= 1 failed, 2 passed in 0.12s =`
const SUMMARY = /^(FAILED|ERROR) (\S.*)$/;
const OUTCOME = /^[A-Z]{4,10} /; // any outcome word, from pytest or a plugin
// The outcomes pytest and pytest-rerunfailures print; checked while a message may continue, where
// `LINE 1: SELECT …` or `HTTP status 404 …` is text, not an outcome.
const KNOWN_OUTCOME = /^(?:PASSED|SKIPPED|XFAIL|XPASS|RERUN) /;
// `-q` ends with an unadorned `2 failed, 1 passed in 65.43s (0:01:05)`.
const QUIET_STATS = /^(?:no tests ran|\d{1,9} [a-z]{1,12}(?:, \d{1,9} [a-z]{1,12}){0,15}) in \d{1,9}(?:\.\d{1,9})?s(?: \(\d{1,4}(?::\d{2}){1,2}\))?$/;
const ENTRY_SEPARATOR = /^_(?: _)+$/;
const SETUP_HEADER = /^ERROR at (?:setup|teardown) of (.+)$/;
const LOCATION_TAIL = /^(?:in [\w<>.]{1,200}|[A-Za-z_][\w.]{0,200})$/; // `in func` (short) or `TypeError` (long)
const EXCEPTION_NAME = /^([A-Za-z_]\w{0,100}(?:\.[A-Za-z_]\w{0,100}){0,20})(?::|$)/;
const LIBRARY = /(?:^|[/\\])(?:site-packages|dist-packages|hostedtoolcache|lib[/\\]python\d[^/\\]{0,20})(?:[/\\]|$)/;
const TRACEBACK = 'Traceback (most recent call last):';
const CONFTEST = "ImportError while loading conftest '";
const CHAINED = [
  'The above exception was the direct cause of the following exception:',
  'During handling of the above exception, another exception occurred:',
];

/**
 * Extracts failures from pytest output and plain Python tracebacks. pytest: each block in the
 * `ERRORS` (`ERROR collecting …`, `ERROR at setup of …`) and `FAILURES` sections, read from
 * long (the default), short or native tracebacks, joined with its `FAILED`/`ERROR` line in
 * the short test summary (`-q`, `-rA`) for the node id; summary lines with no block
 * (`--tb=no`, a cut log) become failures of their own, with the full message pytest prints
 * under them on CI or with `-vv`. `ImportError while loading conftest`
 * and `Traceback (most recent call last):` outside pytest's sections are read too, so a
 * failed `python -c "import app"` step is covered. Captured output, `PASSES` and warnings
 * are skipped. For each failure it keeps the exception text and the innermost frame inside
 * the repository. Lines may carry GitHub Actions timestamps, `##[error]` prefixes, colour
 * codes and CRLF ends. Exact duplicates are dropped and order is kept. Parsing is linear in
 * the log size. Fails only for a log over {@link MAX_PYTEST_LOG_LENGTH} characters.
 */
export function parsePytestLog(text: string, options: PytestLogOptions = {}): ParseResult<PytestLog> {
  if (typeof text !== 'string') return { ok: false, error: 'the log must be a string' };
  if (text.length > MAX_PYTEST_LOG_LENGTH) {
    return { ok: false, error: `the log is longer than ${MAX_PYTEST_LOG_LENGTH} characters; pass the failing step's output` };
  }
  const root = rootPrefix(options.rootDir);
  const out = new Output(root);
  let run = newRun();
  let section: Section = null;
  let block: Block | null = null;
  // What the summary lines that are not entries belong to: pytest prints a multi-line message
  // in full on CI and with `-vv`. 'outcome' after a PASSED, SKIPPED … line, whose text is dropped.
  let more: SummaryEntry | 'outcome' | null = null;

  const close = (): void => {
    if (block) run.blocks.push(block);
    block = null;
  };
  const open = (next: Block | null): void => {
    close();
    if (next && out.failures.length + run.blocks.length >= MAX_PYTEST_FAILURES) out.stop();
    else block = next;
  };

  for (const raw of text.split('\n')) {
    if (out.full) break;
    const line = cleanLogLine(raw);
    const title = line.startsWith('=') ? sepTitle(line, '=') : null;
    if (title !== null) {
      close();
      section = sectionOf(title);
      more = null;
      if (section === 'session') {
        out.addRun(run);
        run = newRun();
      }
      continue;
    }
    if (section === 'summary') {
      const entry = readSummary(line, root);
      if (entry) {
        if (run.summary.length < 2 * MAX_PYTEST_FAILURES) run.summary.push(entry);
        else out.stop();
        more = entry.message[0] === '' ? null : entry;
        continue;
      }
      const messageOpen = more !== null && more !== 'outcome';
      if (KNOWN_OUTCOME.test(line) || (!messageOpen && OUTCOME.test(line))) more = 'outcome';
      else if (line.startsWith('!') && sepTitle(line, '!') !== null) more = null; // `!!! Interrupted: … !!!`
      else if (QUIET_STATS.test(line) || line === TRACEBACK || line.startsWith(CONFTEST)) section = null;
      else if (more !== null) {
        if (more !== 'outcome') addSummaryLine(more, line);
      } else if (line.trim() !== '') section = null; // `-q` with no stats line: the summary is over
      if (section === 'summary') continue;
    }
    const current = block as Block | null; // assigned in closures, so TypeScript narrows it to null
    if (section === 'errors' || section === 'failures') {
      const header = line.startsWith('_') ? readHeader(line, section, root) : undefined;
      if (header !== undefined) open(header);
      else if (line.startsWith('-') && sepTitle(line, '-') !== null) {
        if (current) current.skip = true; // `--- Captured stdout call ---` and the like
      } else if (current) addLine(current, line, root);
      continue;
    }
    if (section !== null) continue;
    if (current && continueTopLevel(current, line, root)) continue;
    close();
    if (line.startsWith(CONFTEST) && line.endsWith("'.")) {
      open(newBlock('pytest', 'suite', repoPath(line.slice(CONFTEST.length, -2), root), null));
    } else if (line === TRACEBACK) {
      const bare = newBlock('python', 'bare', null, null);
      bare.native = 'frames';
      open(bare);
    }
  }
  close();
  out.addRun(run);
  return { ok: true, value: { failures: out.failures, truncated: out.truncated } };
}

type Section = 'session' | 'errors' | 'failures' | 'summary' | 'other' | null;
type Group = 'failure' | 'error' | 'suite' | 'bare';
type Native = 'none' | 'frames' | 'exception' | 'done';

interface Frame {
  readonly file: string;
  readonly line: number;
}

interface Block {
  readonly tool: PythonTool;
  readonly group: Group;
  readonly testFile: string | null;
  readonly test: string | null;
  message: string[];
  messageLength: number;
  eIndent: number;
  inE: boolean;
  native: Native;
  firstFrame: Frame | null;
  repoFrame: Frame | null;
  skip: boolean;
}

interface SummaryEntry {
  readonly outcome: 'FAILED' | 'ERROR';
  readonly testFile: string | null;
  readonly test: string | null;
  /** The text after ` - `, then any lines pytest printed under it. */
  readonly message: string[];
  messageLength: number;
}

interface Run {
  readonly blocks: Block[];
  readonly summary: SummaryEntry[];
}

function newRun(): Run {
  return { blocks: [], summary: [] };
}

function newBlock(tool: PythonTool, group: Group, testFile: string | null, test: string | null): Block {
  return { tool, group, testFile, test, message: [], messageLength: 0, eIndent: 0, inE: false, native: 'none', firstFrame: null, repoFrame: null, skip: false };
}

class Output {
  readonly failures: PytestFailure[] = [];
  truncated = false;
  full = false;
  private readonly seen = new Set<string>();
  private readonly root: string | null;

  constructor(root: string | null) {
    this.root = root;
  }

  /** Joins a run's blocks with its summary lines and keeps the failures, in log order. */
  addRun(run: Run): void {
    const queues = new Map<string, Block[]>();
    for (const block of run.blocks) {
      const key = blockKey(block);
      if (key !== null) (queues.get(key) ?? queues.set(key, []).get(key)!).push(block);
    }
    const matched = new Map<Block, SummaryEntry>();
    const extra: SummaryEntry[] = [];
    for (const entry of run.summary) {
      const block = queues.get(entryKey(entry))?.shift();
      if (block) matched.set(block, entry);
      else extra.push(entry);
    }
    for (const block of run.blocks) this.add(toFailure(block, matched.get(block), this.root));
    for (const entry of extra) this.add(fromSummary(entry, this.root));
  }

  /** Marks the output as cut: failures past the cap were dropped, so reading ends. */
  stop(): void {
    this.truncated = true;
    this.full = true;
  }

  private add(failure: PytestFailure): void {
    const key = JSON.stringify(failure);
    if (this.seen.has(key)) return;
    if (this.failures.length >= MAX_PYTEST_FAILURES) {
      this.stop();
      return;
    }
    this.seen.add(key);
    this.failures.push(failure);
  }
}

function blockKey(block: Block): string | null {
  if (block.group === 'suite') return `suite\0${block.testFile}`;
  if (block.group === 'bare' || block.test === null) return null;
  return `${block.group}\0${block.test}`;
}

function entryKey(entry: SummaryEntry): string {
  if (entry.test === null) return `suite\0${entry.testFile}`;
  return `${entry.outcome === 'FAILED' ? 'failure' : 'error'}\0${entry.test}`;
}

// The text between runs of `ch` and a space on each side (`=== FAILURES ===`), or `null`.
function sepTitle(line: string, ch: string): string | null {
  let start = 0;
  let end = line.length;
  while (start < end && line[start] === ch) start += 1;
  while (end > start && line[end - 1] === ch) end -= 1;
  if (start === 0 || end === line.length || end - start < 3) return null;
  if (line[start] !== ' ' || line[end - 1] !== ' ') return null;
  const title = line.slice(start + 1, end - 1).trim();
  for (const c of title) if (c !== ch && c !== ' ') return title;
  return null;
}

function sectionOf(title: string): Section {
  if (title === 'test session starts') return 'session';
  if (title === 'ERRORS') return 'errors';
  if (title === 'FAILURES') return 'failures';
  if (title === 'short test summary info') return 'summary';
  return STATS.test(title) ? null : 'other';
}

// undefined: not a header line; null: a header that starts no block.
function readHeader(line: string, section: 'errors' | 'failures', root: string | null): Block | null | undefined {
  if (!line.endsWith('_') || ENTRY_SEPARATOR.test(line)) return undefined;
  const title = sepTitle(line, '_');
  if (title === null) return undefined;
  if (section === 'failures') {
    const test = title.startsWith('[doctest] ') ? title.slice(10) : nodeTail(title);
    return newBlock('pytest', 'failure', null, test);
  }
  if (title.startsWith('ERROR collecting ')) {
    const testFile = repoPath(title.slice(17), root);
    return testFile === null ? null : newBlock('pytest', 'suite', testFile, null);
  }
  const setup = SETUP_HEADER.exec(title);
  return newBlock('pytest', 'error', null, nodeTail(setup ? setup[1]! : title));
}

// pytest heads a block with `TestClass.test_name[params]`; the node id uses `::` for the dots
// before the parameters, which may hold dots, `::` and brackets of their own.
function nodeTail(name: string): string {
  const bracket = name.indexOf('[');
  const base = bracket < 0 ? name : name.slice(0, bracket);
  return base.split('.').join('::') + (bracket < 0 ? '' : name.slice(bracket));
}

function readSummary(line: string, root: string | null): SummaryEntry | null {
  const m = SUMMARY.exec(line);
  if (!m) return null;
  const [id, message] = splitSummary(m[2]!);
  const sep = id.indexOf('::');
  const testFile = repoPath(sep < 0 ? id : id.slice(0, sep), root);
  const test = sep < 0 ? null : id.slice(sep + 2);
  return { outcome: m[1] as 'FAILED' | 'ERROR', testFile, test, message: [message], messageLength: message.length };
}

function addSummaryLine(entry: SummaryEntry, line: string): void {
  if (entry.messageLength <= MAX_PYTEST_MESSAGE_LENGTH) entry.message.push(line);
  entry.messageLength += line.length + 1;
}

// `tests/a.py::test_x[a - b] - assert 1 == 2`: the node id ends before the first ` - ` that
// follows its closing bracket, if it has parameters.
function splitSummary(rest: string): [string, string] {
  const dash = rest.indexOf(' - ');
  const bracket = rest.indexOf('[');
  if (bracket >= 0 && (dash < 0 || bracket < dash)) {
    const close = rest.indexOf('] - ', bracket);
    if (close >= 0) return [rest.slice(0, close + 1), rest.slice(close + 4)];
    if (rest.endsWith(']')) return [rest, ''];
  }
  return dash < 0 ? [rest, ''] : [rest.slice(0, dash), rest.slice(dash + 3)];
}

/** Reads one line inside an `ERRORS` or `FAILURES` block, in long, short or native style. */
function addLine(block: Block, line: string, root: string | null): void {
  if (block.skip) return;
  if (line.startsWith('E') && (line.length === 1 || line[1] === ' ')) {
    addE(block, line);
    return;
  }
  block.inE = false;
  if (line === TRACEBACK) {
    block.native = 'frames';
    return;
  }
  const frame = readFrame(line, root);
  if (frame !== undefined) {
    noteFrame(block, frame);
    return;
  }
  if (block.native === 'frames' && line !== '' && !/^\s/.test(line)) startNative(block, line);
  else if (block.native === 'exception') {
    if (line === '') block.native = 'done';
    else push(block, line);
  }
}

/**
 * Reads one line after `ImportError while loading conftest` or a plain `Traceback` line.
 * Returns false when the line does not belong to the block, which then ends.
 */
function continueTopLevel(block: Block, line: string, root: string | null): boolean {
  if (block.group === 'suite') {
    // pytest prints the conftest traceback in short style: frames, indented source, `E` lines.
    if (line.startsWith('E') && (line.length === 1 || line[1] === ' ')) addE(block, line);
    else if (/^\s+\S/.test(line)) return true;
    else {
      const frame = readFrame(line, root);
      if (frame === undefined) return false;
      noteFrame(block, frame);
    }
    return true;
  }
  if (line === TRACEBACK) {
    block.native = 'frames';
    return true;
  }
  if (block.native === 'frames') {
    if (line === '' || /^\s/.test(line)) {
      const frame = readFrame(line, root);
      if (frame !== undefined) noteFrame(block, frame);
    } else startNative(block, line);
    return true;
  }
  if (block.native === 'exception') {
    if (line === '') block.native = 'done';
    else if (/^\s/.test(line)) push(block, line);
    else return false;
    return true;
  }
  return line === '' || CHAINED.includes(line);
}

function addE(block: Block, line: string): void {
  const body = line.slice(1);
  if (!block.inE) {
    // A new group of `E` lines is a new exception (the last of a chain wins).
    resetMessage(block);
    block.eIndent = body.length - body.trimStart().length;
    block.inE = true;
  }
  let i = 0;
  while (i < block.eIndent && body[i] === ' ') i += 1;
  push(block, body.slice(i));
}

function startNative(block: Block, line: string): void {
  resetMessage(block);
  push(block, line);
  block.native = 'exception';
}

function resetMessage(block: Block): void {
  block.message = [];
  block.messageLength = 0;
}

function push(block: Block, line: string): void {
  if (block.messageLength <= MAX_PYTEST_MESSAGE_LENGTH) block.message.push(line);
  block.messageLength += line.length + 1;
}

function noteFrame(block: Block, frame: Frame | null): void {
  if (!frame) return;
  block.firstFrame ??= frame;
  if (inRepo(frame.file)) block.repoFrame = frame;
}

// undefined: not a frame line; null: a frame with no usable path.
function readFrame(line: string, root: string | null): Frame | null | undefined {
  if (/^\s/.test(line)) return readNativeFrame(line.trimStart(), root);
  if (line === '' || line.startsWith('>')) return undefined;
  return readLocation(line, root);
}

// `  File "app/x.py", line 3, in <module>`, from native tracebacks.
function readNativeFrame(text: string, root: string | null): Frame | null | undefined {
  if (!text.startsWith('File "')) return undefined;
  const end = text.indexOf('", line ', 6);
  if (end < 0) return undefined;
  const rest = text.slice(end + 8);
  const comma = rest.indexOf(',');
  const digits = comma < 0 ? rest : rest.slice(0, comma);
  if (!/^\d{1,7}$/.test(digits) || (comma >= 0 && !rest.startsWith(', in ', comma))) return undefined;
  return frameAt(text.slice(6, end), digits, root);
}

// `tests/a.py:12: in test_x` (short) or `tests/a.py:12: AssertionError` and `tests/a.py:12:` (long).
function readLocation(line: string, root: string | null): Frame | null | undefined {
  let loc: string;
  if (line.endsWith(':')) loc = line.slice(0, -1);
  else {
    const sep = line.lastIndexOf(': ');
    if (sep < 0 || !LOCATION_TAIL.test(line.slice(sep + 2))) return undefined;
    loc = line.slice(0, sep);
  }
  const colon = loc.lastIndexOf(':');
  if (colon <= 0) return undefined;
  const digits = loc.slice(colon + 1);
  if (!/^\d{1,7}$/.test(digits)) return undefined;
  return frameAt(loc.slice(0, colon), digits, root);
}

function frameAt(path: string, digits: string, root: string | null): Frame | null {
  const file = repoPath(path, root);
  const line = Number(digits);
  return file === null || line < 1 ? null : { file, line };
}

function inRepo(file: string): boolean {
  if (file.startsWith('<') || LIBRARY.test(file)) return false; // `<frozen importlib._bootstrap>`, `<string>`
  return !(/^[A-Za-z]:\\/.test(file) && file.includes('\\Lib\\')); // a Windows Python install
}

function toFailure(block: Block, entry: SummaryEntry | undefined, root: string | null): PytestFailure {
  let syntax = splitSyntaxFrame(block.message, root);
  if (finishMessage(syntax.lines) === '' && entry) syntax = splitSyntaxFrame(entry.message, root);
  const message = finishMessage(syntax.lines);
  const testFile = entry?.testFile ?? block.testFile ?? (block.group === 'failure' ? (block.firstFrame?.file ?? null) : null);
  const code = codeOf(message);
  // The frame of a SyntaxError is printed after every other location, so it is the innermost.
  const where = syntax.frame ?? block.repoFrame ?? { file: testFile, line: null };
  return {
    tool: block.tool,
    kind: block.group === 'suite' ? 'suite' : kindOf(code),
    code,
    testFile,
    test: block.group === 'suite' || block.group === 'bare' ? null : (entry?.test ?? block.test),
    message,
    file: where.file,
    line: where.line,
  };
}

function fromSummary(entry: SummaryEntry, root: string | null): PytestFailure {
  const syntax = splitSyntaxFrame(entry.message, root);
  const message = finishMessage(syntax.lines);
  const code = codeOf(message);
  return {
    tool: 'pytest',
    kind: entry.test === null ? 'suite' : kindOf(code),
    code,
    testFile: entry.testFile,
    test: entry.test,
    message,
    file: syntax.frame?.file ?? entry.testFile,
    line: syntax.frame?.line ?? null,
  };
}

/**
 * Python prints a `SyntaxError` (or `IndentationError`) as its own frame, `File "x.py", line 3`,
 * then the source line and a caret, then `SyntaxError: …`; pytest repeats that in `E` lines and,
 * on CI, in the summary. Returns the message from the exception line on and the frame when it
 * is inside the repository; any other message comes back unchanged with no frame.
 */
function splitSyntaxFrame(lines: readonly string[], root: string | null): { lines: readonly string[]; frame: Frame | null } {
  const lead = lines[0]?.trimStart() ?? '';
  const frame = lead.startsWith('File "') ? readNativeFrame(lead, root) : undefined;
  if (frame === undefined) return { lines, frame: null };
  const start = lines.findIndex((line, i) => i > 0 && line !== '' && !/^\s/.test(line));
  if (start < 0) return { lines, frame: null };
  return { lines: lines.slice(start), frame: frame && inRepo(frame.file) ? frame : null };
}

function codeOf(message: string): string {
  const newline = message.indexOf('\n');
  const first = newline < 0 ? message : message.slice(0, newline);
  if (first === 'assert' || first.startsWith('assert ')) return 'AssertionError';
  return EXCEPTION_NAME.exec(first)?.[1] ?? 'Exception';
}

function kindOf(code: string): PytestFailureKind {
  // `Failed` is pytest's own: `pytest.fail(…)` and `DID NOT RAISE`.
  return code === 'AssertionError' || code === 'Failed' ? 'assertion' : 'error';
}

function finishMessage(lines: readonly string[]): string {
  const out: string[] = [];
  for (const line of lines) {
    const text = line.trim() === '' ? '' : line;
    if (text === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(text);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  const message = out.join('\n');
  return message.length > MAX_PYTEST_MESSAGE_LENGTH ? `${message.slice(0, MAX_PYTEST_MESSAGE_LENGTH - 1)}…` : message;
}
