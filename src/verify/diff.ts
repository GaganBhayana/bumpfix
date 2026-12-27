import type { ParseResult } from '../version/semver.ts';

/** One changed line of a hunk. `line` counts from 1 in the old file for removals, the new file for additions. */
export interface DiffLine {
  readonly line: number;
  /** The line without its `+` or `-` marker; a trailing `\r` is removed. */
  readonly text: string;
}

/** What a unified diff does to one file. */
export interface DiffFile {
  /** The path before the change, or `null` for a new file. */
  readonly oldPath: string | null;
  /** The path after the change, or `null` for a deleted file. */
  readonly newPath: string | null;
  /** True for a binary change (`Binary files … differ` or `GIT binary patch`); its lines are not listed. */
  readonly binary: boolean;
  readonly added: readonly DiffLine[];
  readonly removed: readonly DiffLine[];
}

/** Longest diff accepted, in UTF-16 units. */
export const MAX_DIFF_LENGTH = 16 * 1024 * 1024;
/** Most files read from one diff. */
export const MAX_DIFF_FILES = 5000;

const HUNK = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/;
const GIT_HEADER = /^diff --git /;
const BINARY = /^(?:Binary files .* differ$|GIT binary patch$)/;
const OCTAL_RUN = /(?:\\[0-7]{3})+/g;

interface OpenFile {
  oldPath: string | null;
  newPath: string | null;
  binary: boolean;
  added: DiffLine[];
  removed: DiffLine[];
}

/**
 * Parses a unified diff as `git diff` (with or without `a/` `b/` prefixes, quoted paths,
 * renames, mode lines and binary markers) or `diff -u` writes it. Text before the first file
 * header, such as a `git format-patch` message, is skipped. Fails when the input is not a
 * string, is longer than {@link MAX_DIFF_LENGTH}, has more than {@link MAX_DIFF_FILES} files,
 * has a hunk whose line counts do not match its header, or has no file at all.
 */
export function parseUnifiedDiff(text: string): ParseResult<readonly DiffFile[]> {
  if (typeof text !== 'string') return { ok: false, error: 'the diff must be a string' };
  if (text.length > MAX_DIFF_LENGTH) return { ok: false, error: `the diff is longer than ${MAX_DIFF_LENGTH} characters` };
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const files: OpenFile[] = [];
  let file: OpenFile | null = null;
  let i = 0;
  const start = (next: OpenFile): ParseResult<never> | null => {
    if (files.length >= MAX_DIFF_FILES) return { ok: false, error: `the diff has more than ${MAX_DIFF_FILES} files` };
    files.push(next);
    file = next;
    return null;
  };
  while (i < lines.length) {
    const line = stripCr(lines[i] ?? '');
    if (GIT_HEADER.test(line)) {
      const paths = gitHeaderPaths(line.slice('diff --git '.length));
      const failed = start({ oldPath: paths?.[0] ?? null, newPath: paths?.[1] ?? null, binary: false, added: [], removed: [] });
      if (failed) return failed;
      i += 1;
      continue;
    }
    const next = stripCr(lines[i + 1] ?? '');
    if (line.startsWith('--- ') && next.startsWith('+++ ')) {
      const oldPath = headerPath(line.slice(4));
      const newPath = headerPath(next.slice(4));
      const current = file as OpenFile | null;
      if (current && current.added.length === 0 && current.removed.length === 0 && !current.binary) {
        current.oldPath = oldPath;
        current.newPath = newPath;
      } else {
        const failed = start({ oldPath, newPath, binary: false, added: [], removed: [] });
        if (failed) return failed;
      }
      i += 2;
      continue;
    }
    const current = file as OpenFile | null;
    if (current === null) {
      i += 1;
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      const read = readHunk(lines, i, hunk, current);
      if (!read.ok) return read;
      i = read.value;
      continue;
    }
    if (line.startsWith('new file mode')) current.oldPath = null;
    else if (line.startsWith('deleted file mode')) current.newPath = null;
    else if (line.startsWith('rename from ')) current.oldPath = unquote(line.slice('rename from '.length));
    else if (line.startsWith('rename to ')) current.newPath = unquote(line.slice('rename to '.length));
    else if (BINARY.test(line)) current.binary = true;
    i += 1;
  }
  if (files.length === 0) return { ok: false, error: 'the diff has no file headers' };
  return { ok: true, value: files };
}

function readHunk(lines: readonly string[], at: number, hunk: RegExpExecArray, file: OpenFile): ParseResult<number> {
  let oldLine = Number(hunk[1]);
  let newLine = Number(hunk[3]);
  let oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
  let newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
  let i = at + 1;
  while (oldLeft > 0 || newLeft > 0) {
    const raw = lines[i];
    if (raw === undefined) return { ok: false, error: `the hunk at diff line ${at + 1} ends early` };
    const line = stripCr(raw);
    const mark = line[0];
    const body = line.slice(1);
    if (mark === '+' && newLeft > 0) {
      file.added.push({ line: newLine, text: body });
      newLine += 1;
      newLeft -= 1;
    } else if (mark === '-' && oldLeft > 0) {
      file.removed.push({ line: oldLine, text: body });
      oldLine += 1;
      oldLeft -= 1;
    } else if ((mark === ' ' || mark === undefined) && oldLeft > 0 && newLeft > 0) {
      // Some tools drop the space marker of a blank context line.
      oldLine += 1;
      newLine += 1;
      oldLeft -= 1;
      newLeft -= 1;
    } else if (mark !== '\\') {
      return { ok: false, error: `the hunk at diff line ${at + 1} does not match its line counts (diff line ${i + 1})` };
    }
    i += 1;
  }
  while (stripCr(lines[i] ?? '').startsWith('\\')) i += 1; // `\ No newline at end of file`
  return { ok: true, value: i };
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** Reads a `---`/`+++` path: `/dev/null` is `null`; a tab and timestamp after it are dropped. */
function headerPath(text: string): string | null {
  const raw = text.startsWith('"') ? text : text.split('\t')[0] ?? '';
  const path = unquote(raw.trimEnd());
  if (path === '/dev/null') return null;
  return stripPrefix(path);
}

/** Reads `a/x b/y` from a `diff --git` line; returns `null` when the split is ambiguous. */
function gitHeaderPaths(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const end = closingQuote(rest);
    if (end < 0) return null;
    const second = rest.slice(end + 2);
    return [stripPrefix(unquote(rest.slice(0, end + 1))), stripPrefix(unquote(second))];
  }
  if (rest.endsWith('"')) {
    const open = rest.lastIndexOf(' "');
    if (open < 0) return null;
    return [stripPrefix(rest.slice(0, open)), stripPrefix(unquote(rest.slice(open + 1)))];
  }
  // Unquoted paths with spaces: the two halves are the same length when the path is unchanged.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === ' ') return [stripPrefix(rest.slice(0, half)), stripPrefix(rest.slice(half + 1))];
  const parts = rest.split(' ');
  return parts.length === 2 ? [stripPrefix(parts[0] ?? ''), stripPrefix(parts[1] ?? '')] : null;
}

function closingQuote(text: string): number {
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '"') return i;
  }
  return -1;
}

function stripPrefix(path: string): string {
  return path.startsWith('a/') || path.startsWith('b/') ? path.slice(2) : path;
}

const ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', r: '\r', v: '\v' };

/** Undoes git's C-style path quoting, octal escapes read as UTF-8 bytes. */
function unquote(text: string): string {
  if (!(text.length >= 2 && text.startsWith('"') && text.endsWith('"'))) return text;
  const inner = text.slice(1, -1).replace(OCTAL_RUN, (run) => {
    const bytes = run.split('\\').slice(1).map((octal) => Number.parseInt(octal, 8));
    return Buffer.from(bytes).toString('utf8');
  });
  return inner.replace(/\\(.)/g, (_, c: string) => ESCAPES[c] ?? c);
}
