import { builtinModules } from 'node:module';
import type { ParseResult } from '../version/semver.ts';
import {
  isPropertyName,
  readJsImports,
  readPythonImports,
  type FileImports,
  type ImportBinding,
  type ImportKind,
  type PackageMatcher,
} from './imports.ts';
import { lexJs, lexPython, type Token } from './lex.ts';

export type { ImportKind } from './imports.ts';

/**
 * The part of a parsed diagnostic the finder reads. `TscDiagnostic`, `TestFailure` and
 * `PytestFailure` all fit; `file` only decides which files are read first.
 */
export interface CallSiteDiagnostic {
  readonly message: string;
  readonly file?: string | null;
}

/**
 * A read-only view of the repository. `list` returns repo-relative paths with `/`
 * separators; `read` returns a file's text, or `null` when it is missing or not text. Either
 * may be async, and a failing `read` only counts the file as unreadable.
 */
export interface RepoView {
  list(): readonly string[] | Promise<readonly string[]>;
  read(path: string): string | null | Promise<string | null>;
}

/** Where a bumped package is imported. `line` and `col` count from 1. */
export interface ImportSite {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  /** The bumped package, as given. */
  readonly package: string;
  /** The module as written, such as `pkg/sub` or `pkg.sub`; cleaned like a snippet. */
  readonly specifier: string;
  readonly kind: ImportKind;
  readonly snippet: string;
}

/** A use of an identifier named in a diagnostic, in a file that imports a bumped package. */
export interface CallSite {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  /** The diagnostic's name this use refers to (`a` for a use of `b` from `{ a as b }`). */
  readonly name: string;
  /** The code that refers to it: `b`, `ns.a` or `.a`. */
  readonly text: string;
  /**
   * `binding`: a local name imported from the package; `member`: a property access, on an
   * import of the package (`ns.a`, `package` set) or on any other value (`.a`, `package` null).
   */
  readonly via: 'binding' | 'member';
  readonly package: string | null;
  readonly snippet: string;
}

/** What {@link findCallSites} found and how much of the repository it looked at. */
export interface CallSiteReport {
  /** Identifiers taken from the diagnostics, in order of first appearance. */
  readonly names: readonly string[];
  readonly imports: readonly ImportSite[];
  readonly callSites: readonly CallSite[];
  /** JS/TS and Python files whose `read` was called, unreadable ones included. */
  readonly filesRead: number;
  /** Candidate files not read because a cap was reached. */
  readonly filesNotRead: number;
  /** Files whose `read` threw or returned no text. */
  readonly filesUnreadable: number;
  /** Files longer than `maxFileLength`, of which only the start was scanned. */
  readonly filesTruncated: number;
  /** Listed paths refused as invalid (not a string, too long, or holding control or bidi characters). */
  readonly pathsRefused: number;
  /** True when imports or call sites past their caps were dropped. */
  readonly truncated: boolean;
}

/** Caps for {@link findCallSites}; each must be a positive integer. */
export interface CallSiteOptions {
  /** Most files read; default {@link MAX_CALLSITE_FILES}. */
  readonly maxFiles?: number;
  /** Longest file text scanned, in UTF-16 units; default {@link MAX_CALLSITE_FILE_LENGTH}. */
  readonly maxFileLength?: number;
  /** Most import sites kept; default {@link MAX_IMPORT_SITES}. */
  readonly maxImports?: number;
  /** Most call sites kept; default {@link MAX_CALL_SITES}. */
  readonly maxCallSites?: number;
}

export const MAX_CALLSITE_FILES = 2000;
export const MAX_CALLSITE_FILE_LENGTH = 1024 * 1024;
export const MAX_IMPORT_SITES = 500;
export const MAX_CALL_SITES = 500;
/** Most diagnostics read and identifiers taken from them. */
export const MAX_CALLSITE_DIAGNOSTICS = 3000;
export const MAX_CALLSITE_NAMES = 200;
/** Longest snippet, not counting a `…` at either end. */
export const MAX_SNIPPET_LENGTH = 160;

const MAX_PACKAGES = 200;
const MAX_PATH_LENGTH = 4096;
/** Longest diagnostic file path matched to a listed path, and most trailing segments tried. */
const MAX_DIAGNOSTIC_PATH_LENGTH = 1024;
const MAX_SUFFIX_SEGMENTS = 32;
const MAX_CHAIN = 8;
/** Longest part of a message searched for names; the parsers cap messages below this. */
const MAX_MESSAGE_SCAN = 16 * 1024;
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const HIDDEN_ALL = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const DOTTED = /^[\p{ID_Start}$_][\p{ID_Continue}$]*(?:\.[\p{ID_Start}$_][\p{ID_Continue}$]*)*$/u;
const NAME_CHAR = /[\p{ID_Continue}$.]/u;
// Each alternative is bounded, so a scan costs at most 200 steps per quote character.
const QUOTED = /'([^'\n]{1,200})'|"([^"\n]{1,200})"|`([^`\n]{1,200})`/g;
const DEFAULT_EXPORT = /\bdefault (?:export|import)|default-import/i;
// Type and value keywords tsc quotes often; they never name an API.
const NOT_API = new Set([
  'string', 'number', 'boolean', 'bigint', 'symbol', 'object', 'any', 'unknown', 'never', 'void',
  'undefined', 'null', 'true', 'false', 'this', 'None', 'True', 'False', 'self',
]);
// Dependency and VCS directories: never read, even when a diagnostic names a file in one.
const DEPENDENCY_DIRS = new Set([
  'node_modules', 'bower_components', 'jspm_packages', 'vendor', 'vendored', 'third_party', 'third-party',
  '.git', '.hg', '.svn', '.venv', 'venv', '.tox', '.nox', 'site-packages', '__pycache__', '.yarn', '.pnpm-store',
]);
// Usually build output or generated code: skipped unless a diagnostic names the file.
const OUTPUT_DIRS = new Set([
  'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.output',
  '__generated__', 'generated',
]);
const GENERATED_FILE = /\.(?:min|bundle|generated|gen)\.[^./]+$|_pb2(?:_grpc)?\.pyi?$/;
const JS_FILE = /\.[cm]?[jt]sx?$/;
const PY_FILE = /\.pyi?$/;
/** What `@types/node` describes: modules imported as `node:x`, or by their bare built-in name. */
const NODE_BUILTINS = new Set(builtinModules);
const NODE_TYPES = '@types/node';

/**
 * Takes identifiers from diagnostic messages, which name APIs only in their text: every
 * quoted identifier or dotted path (`'foo'`, `"a.b"`, the last segment is kept), the name
 * before ` is not a function` / ` is not a constructor` / ` is not defined` (also as
 * `(0 , _pkg.name)`), the name before `()` (Python's `f() got an unexpected keyword
 * argument`), and `default` for messages about default exports or imports. Primitive type
 * names and constants (`string`, `None`) are left out.
 */
export function diagnosticNames(diagnostics: readonly CallSiteDiagnostic[]): string[] {
  const names = new Set<string>();
  const add = (raw: string): void => {
    // ID_Continue admits ZWJ and ZWNJ, which are hidden format characters.
    if (names.size >= MAX_CALLSITE_NAMES || !DOTTED.test(raw) || HIDDEN.test(raw)) return;
    const name = raw.slice(raw.lastIndexOf('.') + 1);
    if (!NOT_API.has(name)) names.add(name);
  };
  for (const diagnostic of diagnostics.slice(0, MAX_CALLSITE_DIAGNOSTICS)) {
    const message = diagnostic.message.slice(0, MAX_MESSAGE_SCAN);
    for (const m of message.matchAll(QUOTED)) add(m[1] ?? m[2] ?? m[3]!);
    for (const marker of [' is not a function', ' is not a constructor', ' is not defined', '()']) {
      for (let at = message.indexOf(marker); at >= 0; at = message.indexOf(marker, at + 1)) add(nameBefore(message, at));
    }
    if (DEFAULT_EXPORT.test(message) && names.size < MAX_CALLSITE_NAMES) names.add('default');
  }
  return [...names];
}

/** The run of identifier characters and dots ending at `end`, past one `)`; at most 200 long. */
function nameBefore(text: string, end: number): string {
  let stop = text[end - 1] === ')' && !text.startsWith('()', end) ? end - 1 : end;
  let start = stop;
  while (start > 0 && stop - start < 200 && NAME_CHAR.test(text[start - 1]!)) start -= 1;
  while (text[start] === '.') start += 1;
  while (stop > start && text[stop - 1] === '.') stop -= 1;
  return text.slice(start, stop);
}

/** Makes a single-line, length-capped snippet of the line around `at`, without hidden characters. */
export function snippetAt(text: string, at: number): string {
  const lo = Math.max(0, at - 60);
  const hi = Math.min(text.length, at + MAX_SNIPPET_LENGTH - 60);
  const before = text.slice(lo, at);
  const after = text.slice(at, hi);
  const lineStart = before.lastIndexOf('\n');
  const lineEnd = after.indexOf('\n');
  const line = (lineStart >= 0 ? before.slice(lineStart + 1) : before) + (lineEnd >= 0 ? after.slice(0, lineEnd) : after);
  const clean = line.replace(HIDDEN_ALL, ' ').replace(/\s+/g, ' ').trim();
  const cutStart = lineStart < 0 && lo > 0 ? '…' : '';
  const cutEnd = lineEnd < 0 && hi < text.length ? '…' : '';
  return `${cutStart}${clean}${cutEnd}`;
}

interface Matchers {
  readonly js: PackageMatcher;
  readonly python: PackageMatcher;
  /** Text one of the packages' module names contains; a file holding none imports none of them. */
  readonly needles: readonly string[];
  /** True when every JS/TS file must be lexed, because built-in modules such as `fs` match. */
  readonly everyJsFile: boolean;
}

function packageMatchers(packages: readonly string[]): Matchers {
  // `@types/a` is imported as `a`, `@types/s__a` as `@s/a`; `@types/node` as Node's built-ins.
  const jsNames = packages.map((p) => (p.startsWith('@types/') ? p.slice(7).replace(/^(.+?)__/, '@$1/') : p));
  const pyNames = packages.map((p) => p.toLowerCase().replace(/-/g, '_'));
  const nodeTypes = packages.indexOf(NODE_TYPES);
  const js: PackageMatcher = (spec) => {
    const i = jsNames.findIndex((n, j) => j !== nodeTypes && (spec === n || spec.startsWith(`${n}/`)));
    if (i >= 0) return packages[i]!;
    return nodeTypes >= 0 && (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) ? NODE_TYPES : null;
  };
  const python: PackageMatcher = (module) => {
    const lower = module.toLowerCase();
    const i = pyNames.findIndex((n) => lower === n || lower.startsWith(`${n}.`));
    return i < 0 ? null : packages[i]!;
  };
  return { js, python, needles: [...jsNames, ...pyNames], everyJsFile: nodeTypes >= 0 };
}

function validate(diagnostics: unknown, packages: unknown, repo: unknown): string | null {
  if (!Array.isArray(diagnostics) || diagnostics.some((d) => typeof d?.message !== 'string')) {
    return 'diagnostics must be an array of objects with a string message';
  }
  if (!Array.isArray(packages) || packages.length > MAX_PACKAGES) {
    return `packages must be an array of at most ${MAX_PACKAGES} names`;
  }
  for (const p of packages) {
    // A leading `.` or `/`, or a `\`, would match relative and absolute module paths; npm and PyPI allow none.
    if (typeof p !== 'string' || p.length === 0 || p.length > 214 || /^[./]|[\s\\]/.test(p) || HIDDEN.test(p)) {
      return `invalid package name ${JSON.stringify(String(p).slice(0, 80))}`;
    }
  }
  const view = repo as Partial<RepoView> | null;
  if (typeof view?.list !== 'function' || typeof view.read !== 'function') return 'repo must have list() and read(path)';
  return null;
}

function positiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`);
  return value;
}

/**
 * True for a path the finder reads: a JS/TS or Python file outside dependency, vendored, build
 * output and generated directories, and not itself a generated or minified file. A file named
 * in a diagnostic is also read when it is only in an output or generated location.
 */
export function isScannedPath(path: string): boolean {
  return pathKind(path) === 'scanned';
}

/** `scanned`; `named-only` (output or generated: read only when a diagnostic names it); `skipped`. */
function pathKind(path: string): 'scanned' | 'named-only' | 'skipped' {
  if (!JS_FILE.test(path) && !PY_FILE.test(path)) return 'skipped';
  const parts = path.split(/[\\/]/);
  if (parts.some((part) => DEPENDENCY_DIRS.has(part))) return 'skipped';
  return parts.some((part) => OUTPUT_DIRS.has(part)) || GENERATED_FILE.test(parts.at(-1)!) ? 'named-only' : 'scanned';
}

/** Orders candidate paths: files named in diagnostics first (output and generated ones too), then the scanned rest sorted. */
function candidates(
  listed: readonly unknown[],
  diagnostics: readonly CallSiteDiagnostic[],
): { paths: string[]; refused: number } {
  let refused = 0;
  const scanned = new Set<string>();
  // Paths a diagnostic may name: the scanned ones plus output and generated files.
  const nameable = new Set<string>();
  for (const p of listed) {
    if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH_LENGTH || HIDDEN.test(p)) {
      refused += 1;
      continue;
    }
    const kind = pathKind(p);
    if (kind !== 'skipped') nameable.add(p);
    if (kind === 'scanned') scanned.add(p);
  }
  const first = new Set<string>();
  const seen = new Set<string>();
  for (const { file } of diagnostics.slice(0, MAX_CALLSITE_DIAGNOSTICS)) {
    if (typeof file !== 'string' || seen.has(file)) continue;
    seen.add(file);
    const path = listedPath(file, nameable);
    if (path !== null) first.add(path);
  }
  const rest = [...scanned].filter((p) => !first.has(p)).sort();
  return { paths: [...first, ...rest], refused };
}

/**
 * The listed path a diagnostic's file refers to: the path itself, or for an absolute or
 * prefixed path such as `/home/runner/work/r/r/src/a.ts`, its longest suffix (cut at a `/`)
 * that is listed. `null` when none is.
 */
function listedPath(file: string, listed: ReadonlySet<string>): string | null {
  if (file.length > MAX_DIAGNOSTIC_PATH_LENGTH) return null;
  const path = file.replace(/\\/g, '/').replace(/^\.\//, '');
  if (listed.has(path)) return path;
  // Suffixes grow as the cut moves left; only the last segments are tried, so a long path
  // costs a bounded number of lookups.
  let longest: string | null = null;
  let cut = path.length;
  for (let n = 0; n < MAX_SUFFIX_SEGMENTS && cut > 0; n++) {
    cut = path.lastIndexOf('/', cut - 1);
    if (cut < 0) break;
    const suffix = path.slice(cut + 1);
    if (listed.has(suffix)) longest = suffix;
  }
  return longest;
}

/**
 * Finds where bumped packages are imported in a repository's JS/TS and Python files, and the
 * call sites of identifiers named in the diagnostics in those files: uses of local names
 * imported from a package (`b` from `import { a as b }` or `from x import a as b` counts as
 * `a`), members of namespace and module imports (`ns.a`, `z.a` from `import x.y as z`), and
 * property accesses `.a` on any value in a file that imports a package. Matching is lexical
 * and linear: comments and strings never match, scopes and shadowing are not tracked, and
 * import lines are not uses. Python packages match by module name (lowercase, `-` as `_`), so
 * pass the import name when it differs (`yaml` for `PyYAML`); `@types/node` matches Node's
 * built-in modules (`node:fs`, `fs`, `fs/promises`). Package names starting with `.` or `/`
 * are refused. Skips `node_modules`, vendored and generated paths (see {@link isScannedPath}),
 * but reads a file named in a diagnostic even in an output or generated location (never in a
 * dependency directory). Reads at most `maxFiles` files, files named in diagnostics first (an
 * absolute CI path matches the listed path it ends with), and scans at most `maxFileLength` of
 * each. Names, code text and snippets carry no control, format (bidi, zero-width) or
 * line-separator characters. Fails only for invalid input or a failing `list`.
 */
export async function findCallSites(
  diagnostics: readonly CallSiteDiagnostic[],
  packages: readonly string[],
  repo: RepoView,
  options: CallSiteOptions = {},
): Promise<ParseResult<CallSiteReport>> {
  const invalid = validate(diagnostics, packages, repo);
  if (invalid) return { ok: false, error: invalid };
  const caps = {
    files: positiveInt(options.maxFiles, MAX_CALLSITE_FILES, 'maxFiles'),
    length: positiveInt(options.maxFileLength, MAX_CALLSITE_FILE_LENGTH, 'maxFileLength'),
    imports: positiveInt(options.maxImports, MAX_IMPORT_SITES, 'maxImports'),
    callSites: positiveInt(options.maxCallSites, MAX_CALL_SITES, 'maxCallSites'),
  };
  let listed: unknown;
  try {
    listed = await repo.list();
  } catch {
    return { ok: false, error: 'listing the repository failed' };
  }
  if (!Array.isArray(listed)) return { ok: false, error: 'repo.list() must return an array of paths' };
  const names = diagnosticNames(diagnostics);
  const { paths, refused } = packages.length === 0 ? { paths: [], refused: 0 } : candidates(listed, diagnostics);
  const scan = new Scan(names, packageMatchers(packages), caps);
  let index = 0;
  for (; index < paths.length && scan.filesRead < caps.files && !scan.full(); index++) {
    await scan.file(repo, paths[index]!);
  }
  return {
    ok: true,
    value: {
      names,
      imports: scan.imports,
      callSites: scan.callSites,
      filesRead: scan.filesRead,
      filesNotRead: paths.length - index,
      filesUnreadable: scan.filesUnreadable,
      filesTruncated: scan.filesTruncated,
      pathsRefused: refused,
      // Stopping early with both lists full may leave matches in the unread files.
      truncated: scan.truncated || (scan.full() && index < paths.length),
    },
  };
}

interface ScanCaps {
  readonly length: number;
  readonly imports: number;
  readonly callSites: number;
}

/** The running state of one {@link findCallSites} call. */
class Scan {
  readonly imports: ImportSite[] = [];
  readonly callSites: CallSite[] = [];
  filesRead = 0;
  filesUnreadable = 0;
  filesTruncated = 0;
  truncated = false;
  private readonly names: Set<string>;
  private readonly matchers: ReturnType<typeof packageMatchers>;
  private readonly caps: ScanCaps;

  constructor(names: readonly string[], matchers: ReturnType<typeof packageMatchers>, caps: ScanCaps) {
    this.names = new Set(names);
    this.matchers = matchers;
    this.caps = caps;
  }

  /** True when both result lists are at their caps, so reading on cannot add anything. */
  full(): boolean {
    return this.imports.length >= this.caps.imports && this.callSites.length >= this.caps.callSites;
  }

  async file(repo: RepoView, path: string): Promise<void> {
    this.filesRead += 1;
    let text: unknown;
    try {
      text = await repo.read(path);
    } catch {
      text = null;
    }
    if (typeof text !== 'string') {
      this.filesUnreadable += 1;
      return;
    }
    if (text.length > this.caps.length) this.filesTruncated += 1;
    this.scanText(path, text.length > this.caps.length ? text.slice(0, this.caps.length) : text);
  }

  private scanText(path: string, text: string): void {
    const python = PY_FILE.test(path);
    const lower = python ? text.toLowerCase() : text;
    if (!(this.matchers.everyJsFile && !python) && !this.matchers.needles.some((n) => lower.includes(n))) return;
    const tokens = python ? lexPython(text) : lexJs(text);
    const found = python ? readPythonImports(tokens, this.matchers.python) : readJsImports(tokens, this.matchers.js);
    for (const s of found.statements) {
      if (!this.keep(this.imports, this.caps.imports)) break;
      const specifier = s.specifier.replace(HIDDEN_ALL, '').slice(0, MAX_SNIPPET_LENGTH);
      const { line, col, start } = s.token;
      this.imports.push({ file: path, line, col, package: s.package, specifier, kind: s.kind, snippet: snippetAt(text, start) });
    }
    if (found.statements.length > 0 && this.names.size > 0) this.uses(path, text, tokens, found, python);
  }

  /** Whether a list has room; marks the report truncated when it does not. */
  private keep(list: readonly unknown[], cap: number): boolean {
    if (list.length < cap) return true;
    this.truncated = true;
    return false;
  }

  private uses(path: string, text: string, tokens: readonly Token[], found: FileImports, python: boolean): void {
    const star = found.starPackages[0];
    const add = (at: Token, name: string, code: string, via: CallSite['via'], pkg: string | null): boolean => {
      if (!this.keep(this.callSites, this.caps.callSites)) return false;
      const snippet = snippetAt(text, at.start);
      const clean = code.replace(HIDDEN_ALL, '');
      this.callSites.push({ file: path, line: at.line, col: at.col, name, text: clean, via, package: pkg, snippet });
      return true;
    };
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t.kind !== 'name' || found.declared[i] === 1) continue;
      if (isPropertyName(tokens, i)) {
        if (this.names.has(t.text) && !add(t, t.text, `.${t.text}`, 'member', null)) return;
        continue;
      }
      const starred = star !== undefined && this.names.has(t.text);
      const binding: ImportBinding | undefined =
        found.bindings.get(t.text) ?? (starred ? { local: t.text, imported: t.text, package: star } : undefined);
      if (!binding || isKeyOrParameter(tokens, i, python)) continue;
      const chain = this.chain(tokens, i);
      if (chain.hit >= 0) {
        const code = tokens.slice(i, chain.hit + 1).filter((x) => x.kind === 'name').map((x) => x.text).join('.');
        if (!add(t, tokens[chain.hit]!.text, code, 'member', binding.package)) return;
      } else if (this.names.has(binding.imported) || this.names.has(binding.local)) {
        const byLocal = binding.imported === '*' || (binding.imported === 'default' && !this.names.has('default'));
        const name = byLocal ? binding.local : binding.imported;
        if (!add(t, name, t.text, 'binding', binding.package)) return;
      }
      i = chain.end;
    }
  }

  /** Follows `.x.y` after the name at `i`: the first segment named in a diagnostic, and the chain's last index. */
  private chain(tokens: readonly Token[], i: number): { hit: number; end: number } {
    let end = i;
    let hit = -1;
    for (let n = 0; n < MAX_CHAIN; n++) {
      const dot = tokens[end + 1];
      const next = tokens[end + 2];
      if (dot?.kind !== 'punct' || (dot.text !== '.' && dot.text !== '?.') || next?.kind !== 'name') break;
      end += 2;
      if (hit < 0 && this.names.has(next.text)) hit = end;
    }
    return { hit, end };
  }
}

/**
 * True when the name at `i` is an object key, a parameter or a keyword argument rather than
 * a use: after `(`, `,` (or `{` in JS/TS) and before `:` (`{ b: 1 }`, `(b: T)`, `def f(b: int)`)
 * or a single `=` (`f(b=1)`, `function f(b = 1)`).
 */
function isKeyOrParameter(tokens: readonly Token[], i: number, python: boolean): boolean {
  const prev = tokens[i - 1];
  const next = tokens[i + 1];
  if (prev?.kind !== 'punct' || next?.kind !== 'punct') return false;
  if (prev.text !== '(' && prev.text !== ',' && (python || prev.text !== '{')) return false;
  return next.text === ':' || (next.text === '=' && tokens[i + 2]?.text !== '=');
}
