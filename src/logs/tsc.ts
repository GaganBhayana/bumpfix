import type { ParseResult } from '../version/semver.ts';

/** How tsc labels a diagnostic. */
export type TscCategory = 'error' | 'warning' | 'message';

interface TscDiagnosticBase {
  readonly tool: 'tsc';
  /** The diagnostic code as tsc prints it, such as `TS2322`. */
  readonly code: string;
  readonly category: TscCategory;
  /**
   * The message as printed: the header text, then any message-chain lines joined with
   * `\n`, keeping their indentation. Colour codes and control characters are removed.
   */
  readonly message: string;
}

/** A diagnostic tied to a place in a file. `line` and `col` count from 1. */
export interface TscFileDiagnostic extends TscDiagnosticBase {
  /** The path exactly as tsc printed it (relative, absolute or Windows style). */
  readonly file: string;
  readonly line: number;
  readonly col: number;
}

/** A diagnostic with no location, such as `error TS5023: Unknown compiler option`. */
export interface TscGlobalDiagnostic extends TscDiagnosticBase {
  readonly file: null;
  readonly line: null;
  readonly col: null;
}

export type TscDiagnostic = TscFileDiagnostic | TscGlobalDiagnostic;

/** What a log holds. `truncated` is true when diagnostics past the cap were dropped. */
export interface TscLog {
  readonly diagnostics: readonly TscDiagnostic[];
  readonly truncated: boolean;
}

/** Longest log accepted, in UTF-16 units; pass the failing step's output, not a whole run. */
export const MAX_TSC_LOG_LENGTH = 16 * 1024 * 1024;
/** Most diagnostics kept from one log. */
export const MAX_TSC_DIAGNOSTICS = 1000;
/** Longest message kept; longer chains are cut and end in `…`. */
export const MAX_TSC_MESSAGE_LENGTH = 8192;
const MAX_HEADER_LINE = 64 * 1024;
const MAX_PATH_LENGTH = 4096;

// Every pattern is anchored. The lazy path stops at the first location that is followed by
// a category, and each attempt only scans the digit run after one `(` or `:`, so matching
// stays linear in the line length.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z ?/;
const ACTIONS_COMMAND = /^##\[[a-z]{1,16}\]/;
const ANSI = /\x1b\[[0-9;?]{0,32}[ -/]{0,4}[@-~]/g;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const PAREN_FORM = /^(\S.*?)\((\d{1,7}),(\d{1,7})\): (error|warning|message) TS(\d{1,6}): ?(.*)$/;
const PRETTY_FORM = /^(\S.*?):(\d{1,7}):(\d{1,7}) - (error|warning|message) TS(\d{1,6}): ?(.*)$/;
const GLOBAL_FORM = /^(error|warning|message) TS(\d{1,6}): ?(.*)$/;
// A runner's line prefix: pnpm `packages/web typecheck: `, Turborepo `web:typecheck: `, Lerna
// `--stream` `@acme/web: `, concurrently `[0] ` or `[tsc] `, Yarn `workspaces foreach`
// `[@acme/web]: `. Names hold no parentheses or brackets, so a `file(1,2): ` location is never
// taken for a prefix.
const WORKSPACE_PREFIX = /^(?:\[[^\]\s]{1,200}\]:? |[^\s:()[\]]{1,200}(?:[ :][^\s:()[\]]{1,200})?: )/;
// tsc indents each message-chain level by two spaces; pnpm's " ELIFECYCLE" badge has one.
const CHAIN_LINE = /^(?:  |\t)\s*\S/;

/**
 * Extracts TypeScript compiler diagnostics from CI output: `file(line,col): error TS1234: …`
 * (`--pretty false`, the default when output is not a terminal) and the pretty
 * `file:line:col - error TS1234: …` form with its colour codes, code frames and related
 * locations, which are skipped. Indented lines straight after a header are the message
 * chain. Lines may carry a GitHub Actions timestamp, a `##[error]`-style prefix, or a pnpm,
 * Turborepo, Lerna, Yarn or concurrently prefix; chain lines join the open diagnostic with the same prefix,
 * so the interleaved output of parallel tasks stays apart. Diagnostics with no file
 * (`error TS5083: …`) are kept with `file`, `line` and `col` set to `null`. Workflow
 * commands such as `::error file=…::` are not read. Exact duplicates are dropped, order is
 * kept, and parsing is linear in the log size. Fails only for a log over
 * {@link MAX_TSC_LOG_LENGTH} characters.
 */
export function parseTscLog(text: string): ParseResult<TscLog> {
  if (typeof text !== 'string') return { ok: false, error: 'the log must be a string' };
  if (text.length > MAX_TSC_LOG_LENGTH) {
    return { ok: false, error: `the log is longer than ${MAX_TSC_LOG_LENGTH} characters; pass the failing step's output` };
  }
  const entries: Entry[] = [];
  const open = new Map<string, Entry>();
  const seen = new Set<string>();
  let kept = 0;
  let truncated = false;
  const close = (prefix: string): void => {
    const entry = open.get(prefix);
    if (!entry) return;
    open.delete(prefix);
    entry.diagnostic = toDiagnostic(entry.header, entry.chain);
    const key = JSON.stringify(entry.diagnostic);
    if (seen.has(key)) {
      entry.diagnostic = null;
      kept -= 1;
    } else {
      seen.add(key);
    }
  };
  for (const raw of text.split('\n')) {
    const line = cleanLine(raw);
    const prefix = WORKSPACE_PREFIX.exec(line)?.[0];
    const owner = (prefix !== undefined && open.has(prefix) ? prefix : undefined) ?? (open.has('') ? '' : undefined);
    const entry = owner === undefined ? undefined : open.get(owner);
    if (entry && owner !== undefined && CHAIN_LINE.test(line.slice(owner.length))) {
      const rest = line.slice(owner.length);
      if (entry.length < MAX_TSC_MESSAGE_LENGTH) entry.chain.push(rest);
      entry.length += rest.length + 1;
      continue;
    }
    if (prefix !== undefined) close(prefix);
    close('');
    const header = readHeader(line, prefix);
    if (!header) continue;
    if (kept >= MAX_TSC_DIAGNOSTICS) {
      truncated = true;
      break;
    }
    close(header.prefix);
    const next: Entry = { header, chain: [], length: header.message.length, diagnostic: null };
    entries.push(next);
    open.set(header.prefix, next);
    kept += 1;
  }
  for (const prefix of [...open.keys()]) close(prefix);
  const diagnostics = entries.flatMap((entry) => (entry.diagnostic ? [entry.diagnostic] : []));
  return { ok: true, value: { diagnostics, truncated } };
}

interface Entry {
  readonly header: Header;
  readonly chain: string[];
  length: number;
  diagnostic: TscDiagnostic | null;
}

interface Header {
  readonly prefix: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly col: number | null;
  readonly category: TscCategory;
  readonly code: string;
  readonly message: string;
}

function cleanLine(raw: string): string {
  let line = raw.length > MAX_HEADER_LINE ? raw.slice(0, MAX_HEADER_LINE) : raw;
  line = line.replace(ANSI, '').replace(CONTROL, (c) => (c === '\t' ? '\t' : ''));
  return line.replace(TIMESTAMP, '').replace(ACTIONS_COMMAND, '').trimEnd();
}

// A located diagnostic after a workspace prefix wins over reading the prefix as part of the
// path; a path with a space (`src/my dir/a.ts(1,7): …`) leaves no located diagnostic after
// the would-be prefix, so it is read whole.
function readHeader(line: string, prefix: string | undefined): Header | null {
  const rest = prefix === undefined ? '' : line.slice(prefix.length);
  return (
    (prefix === undefined ? null : readLocated(rest, prefix)) ??
    readLocated(line, '') ??
    readGlobal(line, '') ??
    (prefix === undefined ? null : readGlobal(rest, prefix))
  );
}

function readLocated(line: string, prefix: string): Header | null {
  const m = PAREN_FORM.exec(line) ?? PRETTY_FORM.exec(line);
  if (!m) return null;
  const file = m[1]!.trim();
  const lineNo = Number(m[2]);
  const col = Number(m[3]);
  if (file.length > MAX_PATH_LENGTH || lineNo < 1 || col < 1) return null;
  return { prefix, file, line: lineNo, col, category: m[4] as TscCategory, code: `TS${m[5]}`, message: m[6]!.trim() };
}

function readGlobal(line: string, prefix: string): Header | null {
  const m = GLOBAL_FORM.exec(line);
  if (!m) return null;
  return { prefix, file: null, line: null, col: null, category: m[1] as TscCategory, code: `TS${m[2]}`, message: m[3]!.trim() };
}

function toDiagnostic(header: Header, chain: readonly string[]): TscDiagnostic {
  let message = [header.message, ...chain].join('\n');
  if (message.length > MAX_TSC_MESSAGE_LENGTH) message = `${message.slice(0, MAX_TSC_MESSAGE_LENGTH - 1)}…`;
  const base = { tool: 'tsc' as const, code: header.code, category: header.category, message };
  if (header.file === null || header.line === null || header.col === null) {
    return { ...base, file: null, line: null, col: null };
  }
  return { ...base, file: header.file, line: header.line, col: header.col };
}
