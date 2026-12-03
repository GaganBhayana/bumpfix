import type { ParseResult } from '../version/semver.ts';
import { classifyPep440Bump, comparePep440, parsePep440, type Pep440Version } from '../version/pep440.ts';
import { MAX_MANIFEST_LENGTH, type ChangeKind, type DependencyChange } from './npm.ts';

/** One dependency read from a requirements file or from `pyproject.toml`. */
export interface PythonRequirement {
  /** Name as written; matching uses {@link normalizePackageName}. */
  readonly name: string;
  /** Extras, lowercased and sorted: `requests[Socks,security]` gives `['security', 'socks']`. */
  readonly extras: readonly string[];
  /**
   * Version specifier with whitespace and parentheses removed (`>=1.0,<2`), `@ <url>` for a
   * direct reference, or `''` when any version is allowed.
   */
  readonly spec: string;
  /** Environment marker as written after `;`, such as `python_version < "3.11"`. */
  readonly marker?: string;
  /** 1-based line where the requirement starts. */
  readonly line: number;
}

/** A line or array item that was not read as a requirement, and why. */
export interface SkippedRequirement {
  readonly line: number;
  /** The text, cut to 80 characters. */
  readonly text: string;
  readonly reason: string;
}

/** The requirements of one Python manifest. */
export interface PythonManifest {
  readonly requirements: readonly PythonRequirement[];
  readonly skipped: readonly SkippedRequirement[];
}

/**
 * A Python dependency whose spec changed. It has the same fields and kinds as the npm
 * {@link DependencyChange}; `from`/`to` are {@link PythonRequirement.spec} values and
 * `fromVersion`/`toVersion` the version each spec pins or starts from (`==2.1` and `>=2.1,<3`
 * both give `2.1`). A dependency is identified by its normalised name plus its marker, so
 * the same package under two markers is two dependencies. `range` also covers a change of
 * extras only, and `unknown` covers direct references and non-PEP 440 versions.
 */
export interface PythonDependencyChange extends Omit<DependencyChange, 'section'> {
  /** `project.dependencies`, or the requirements file name the caller passed. */
  readonly section: string;
  readonly marker?: string;
  /** Extras of the new requirement (of the old one when removed), when there are any. */
  readonly extras?: readonly string[];
}

/** Section name for dependencies read from `pyproject.toml`. */
export const PYPROJECT_SECTION = 'project.dependencies';
/** Default section name for dependencies read from a requirements file. */
export const REQUIREMENTS_SECTION = 'requirements';
/** Longest single requirement accepted, after comments and hashes are removed. */
const MAX_REQUIREMENT_LENGTH = 1024;

const fail = (error: string): ParseResult<never> => ({ ok: false, error });
const cut = (text: string): string => (text.length > 80 ? `${text.slice(0, 80)}…` : text);
const quote = (text: string): string => JSON.stringify(cut(text));

/** PEP 503 name normalisation: lowercase, with runs of `-`, `_` and `.` turned into one `-`. */
export function normalizePackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

const NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?/;
const CLAUSE_RE = /^(===|~=|==|!=|<=|>=|<|>)([A-Za-z0-9.*+!_-]+)$/;

/**
 * Parses one PEP 508 requirement such as `requests[socks]>=2.31,<3 ; python_version < "3.12"`
 * or `pkg @ https://example.com/pkg.whl`. Comments, hashes and pip options must already be
 * removed. The result has `line` 0; manifest parsers set the real line.
 */
export function parseRequirement(text: string): ParseResult<PythonRequirement> {
  const trimmed = text.trim();
  if (trimmed.length > MAX_REQUIREMENT_LENGTH) return fail(`requirement longer than ${MAX_REQUIREMENT_LENGTH} characters`);
  const name = NAME_RE.exec(trimmed)?.[0];
  if (name === undefined) return fail(`no package name in ${quote(trimmed)}`);
  let rest = trimmed.slice(name.length).trimStart();
  let extras: string[] = [];
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    const list = close === -1 ? undefined : parseExtras(rest.slice(1, close));
    if (list === undefined) return fail(`invalid extras in ${quote(trimmed)}`);
    extras = list;
    rest = rest.slice(close + 1).trimStart();
  }
  const semi = markerStart(rest);
  const head = semi === -1 ? rest : rest.slice(0, semi);
  const marker = semi === -1 ? undefined : rest.slice(semi + 1).trim();
  if (marker === '') return fail(`empty marker in ${quote(trimmed)}`);
  const spec = head.startsWith('@') ? directReference(head) : parseSpecifier(head);
  if (spec === undefined) return fail(`invalid version specifier in ${quote(trimmed)}`);
  return { ok: true, value: { name, extras, spec, ...(marker !== undefined && { marker }), line: 0 } };
}

/** Index of the `;` before a marker, or -1. A URL may contain `;`, so after one it must follow whitespace. */
function markerStart(rest: string): number {
  if (!rest.startsWith('@')) return rest.indexOf(';');
  const m = /\s;/.exec(rest);
  return m ? m.index + 1 : -1;
}

function parseExtras(text: string): string[] | undefined {
  if (text.trim() === '') return [];
  const extras = text.split(',').map((extra) => extra.trim());
  if (!extras.every((extra) => NAME_RE.exec(extra)?.[0] === extra)) return undefined;
  return [...new Set(extras.map(normalizePackageName))].sort();
}

function directReference(text: string): string | undefined {
  const url = text.slice(1).trim();
  return url === '' || /\s/.test(url) ? undefined : `@ ${url}`;
}

/** One clause as written: whitespace is allowed between the operator and the version only. */
const WRITTEN_CLAUSE_RE = /^(===|~=|==|!=|<=|>=|<|>)\s*(\S+)$/;

/**
 * Validates comma-separated clauses and returns them without whitespace or wrapping
 * parentheses. Versions must be PEP 440 (except after `===`), `~=` needs two release
 * segments, a `.*` wildcard only follows the release segments of `==`/`!=`, and a local
 * label (`+abc`) is only allowed with `==`/`!=`.
 */
function parseSpecifier(text: string): string | undefined {
  let spec = text.trim();
  if (spec.startsWith('(') && spec.endsWith(')')) spec = spec.slice(1, -1).trim();
  if (spec === '') return '';
  const clauses: string[] = [];
  for (const written of spec.split(',')) {
    const [, operator = '', version = ''] = WRITTEN_CLAUSE_RE.exec(written.trim()) ?? [];
    if (!CLAUSE_RE.test(operator + version) || !validClauseVersion(operator, version)) return undefined;
    clauses.push(operator + version);
  }
  return clauses.join(',');
}

function validClauseVersion(operator: string, version: string): boolean {
  if (operator === '===') return !version.includes('*');
  const wildcard = version.endsWith('.*');
  const parsed = parsePep440(wildcard ? version.slice(0, -2) : version);
  if (!parsed.ok) return false;
  const { release, pre, post, dev, local } = parsed.value;
  if (wildcard) return (operator === '==' || operator === '!=') && !pre && post === undefined && dev === undefined && !local;
  if (local !== undefined && operator !== '==' && operator !== '!=') return false;
  return operator !== '~=' || release.length >= 2;
}

interface Floor {
  readonly text: string;
  readonly version: Pep440Version;
}

/**
 * The version a spec pins (`==`, `===`) or else its highest lower bound (`>=`, `>`, `~=`,
 * `==X.*` counts as `>=X`). `none` when no clause gives one (`<2`, `!=1.5`, `''`);
 * `invalid` for a direct reference or a version that is not PEP 440.
 */
function specFloor(spec: string): Floor | 'none' | 'invalid' {
  if (spec.startsWith('@')) return 'invalid';
  if (spec === '') return 'none';
  let floor: Floor | undefined;
  for (const clause of spec.split(',')) {
    const [, operator = '', raw = ''] = CLAUSE_RE.exec(clause) ?? [];
    if (operator === '<' || operator === '<=' || operator === '!=') continue;
    const wildcard = raw.endsWith('.*');
    const text = wildcard ? raw.slice(0, -2) : raw;
    const parsed = parsePep440(text);
    if (!parsed.ok) return 'invalid';
    if ((operator === '==' || operator === '===') && !wildcard) return { text, version: parsed.value };
    if (floor === undefined || comparePep440(parsed.value, floor.version) > 0) floor = { text, version: parsed.value };
  }
  return floor ?? 'none';
}

/** The version a Python spec pins or starts from, as written; `undefined` when there is none. */
export function lowestPythonVersion(spec: string): string | undefined {
  const floor = specFloor(spec);
  return typeof floor === 'string' ? undefined : floor.text;
}

/**
 * Parses a pip requirements file. Handles full-line and inline (` #`) comments, blank
 * lines, `\` continuations, CRLF and a BOM, and strips `--hash` and other per-requirement
 * options. Option lines (`-r`, `-c`, `-e`, `--index-url`), bare URLs and paths, invalid
 * lines and repeats of the same name and marker are listed in `skipped`. Fails only when
 * the text is longer than `MAX_MANIFEST_LENGTH`.
 */
export function parseRequirementsTxt(text: string): ParseResult<PythonManifest> {
  if (text.length > MAX_MANIFEST_LENGTH) return fail(`requirements file is longer than ${MAX_MANIFEST_LENGTH} characters`);
  const collector = new Collector();
  for (const { line, content } of logicalLines(text.replace(/^\uFEFF/, ''))) {
    if (content === '') continue;
    if (content.startsWith('-')) collector.skip(line, content, `unsupported option ${quote(content.split(/\s/, 1)[0] ?? '')}`);
    else if (isUrlOrPath(content)) collector.skip(line, content, 'URL or path without a package name');
    else collector.add(line, content.split(/\s--[A-Za-z]/, 1)[0] ?? '');
  }
  return { ok: true, value: collector.manifest() };
}

/** A name, optional extras and `@`: a PEP 508 direct reference such as `pkg@https://…/pkg.whl`. */
const NAMED_URL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\s*(?:\[[^\]]*\])?\s*@/;
/** Archive suffixes pip installs from a local path (its `ARCHIVE_EXTENSIONS`). */
const ARCHIVE_RE = /\.(?:whl|zip|tar|tar\.gz|tgz|tar\.bz2|tbz|tar\.xz|txz|tlz|tar\.lz|tar\.lzma)$/i;

/** True for a line that installs from a URL, a directory or an archive file instead of by name. */
function isUrlOrPath(content: string): boolean {
  if (NAMED_URL_RE.test(content)) return false;
  const first = content.split(/\s/, 1)[0] ?? '';
  return /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|\.{0,2}\/)/.test(first) || ARCHIVE_RE.test(first);
}

/**
 * Joins `\` continuations after removing comments, directly as pip does (`requ\` then
 * `ests==1` is `requests==1`); yields trimmed text with its first line number.
 */
function* logicalLines(text: string): Generator<{ line: number; content: string }> {
  const parts: string[] = [];
  let start = 0;
  const lines = text.split(/\r?\n|\r/);
  for (let i = 0; i < lines.length; i++) {
    if (parts.length === 0) start = i + 1;
    const raw = lines[i] ?? '';
    const hash = /(?:^|\s)#/.exec(raw);
    const code = (hash ? raw.slice(0, hash.index) : raw).trimEnd();
    if (code.endsWith('\\') && i < lines.length - 1) {
      parts.push(code.slice(0, -1));
      continue;
    }
    parts.push(code);
    yield { line: start, content: parts.join('').trim() };
    parts.length = 0;
  }
}

/** Gathers requirements in order, keeping the first of each name and marker. */
class Collector {
  readonly #requirements: PythonRequirement[] = [];
  readonly #skipped: SkippedRequirement[] = [];
  readonly #keys = new Set<string>();

  add(line: number, text: string): void {
    const parsed = parseRequirement(text);
    if (!parsed.ok) return this.skip(line, text, parsed.error);
    const key = requirementKey(parsed.value);
    if (this.#keys.has(key)) return this.skip(line, text, 'duplicate requirement');
    this.#keys.add(key);
    this.#requirements.push({ ...parsed.value, line });
  }

  skip(line: number, text: string, reason: string): void {
    this.#skipped.push({ line, text: cut(text.trim()), reason });
  }

  manifest(): PythonManifest {
    return { requirements: [...this.#requirements], skipped: [...this.#skipped] };
  }
}

/** Identity of a requirement: normalised name, then the marker without spaces and with one quote style. */
function requirementKey(req: PythonRequirement): string {
  return `${normalizePackageName(req.name)} ${normalizeMarker(req.marker ?? '')}`;
}

function normalizeMarker(marker: string): string {
  let out = '';
  let inQuote = '';
  for (const ch of marker) {
    if (inQuote === '' && (ch === '"' || ch === "'")) inQuote = ch;
    else if (ch === inQuote) inQuote = '';
    if (inQuote === '' && /\s/.test(ch)) continue;
    out += ch === "'" || (ch === '"' && inQuote !== "'") ? '"' : ch;
  }
  return out;
}

/**
 * Reads the `dependencies` array of the `[project]` table in `pyproject.toml`, using a
 * small TOML subset: table headers, comments, multi-line arrays with trailing commas, and
 * basic or literal strings with escapes. Other tables, `[project.optional-dependencies]`,
 * dotted keys (`project.dependencies = …`) and inline tables are not read. A missing table
 * or key gives no requirements. Fails on a malformed array or string, a repeated
 * `[project]` table or `dependencies` key, or text longer than `MAX_MANIFEST_LENGTH`.
 */
export function parsePyprojectDependencies(text: string): ParseResult<PythonManifest> {
  if (text.length > MAX_MANIFEST_LENGTH) return fail(`pyproject.toml is longer than ${MAX_MANIFEST_LENGTH} characters`);
  const items = findProjectDependencies(text.replace(/^\uFEFF/, ''));
  if (!items.ok) return items;
  const collector = new Collector();
  for (const { line, value } of items.value) collector.add(line, value);
  return { ok: true, value: collector.manifest() };
}

interface ArrayItem {
  readonly line: number;
  readonly value: string;
}

/** Scans lines for `[project]` and its `dependencies = [` key, skipping multi-line strings elsewhere. */
function findProjectDependencies(text: string): ParseResult<ArrayItem[]> {
  let items: ArrayItem[] | undefined;
  let inProject = false;
  let seenProject = false;
  let openString = '';
  let resumeAt = 0;
  let offset = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; offset += (lines[i] ?? '').length + 1, i++) {
    const raw = lines[i] ?? '';
    if (offset < resumeAt) continue;
    if (openString !== '') {
      if (raw.includes(openString)) openString = '';
      continue;
    }
    const line = raw.trim();
    const header = tableHeader(line);
    if (header !== undefined) {
      inProject = header === 'project';
      if (inProject && seenProject) return fail(`pyproject.toml line ${i + 1}: duplicate [project] table`);
      seenProject ||= inProject;
    } else if (inProject && /^(?:dependencies|"dependencies"|'dependencies')\s*=/.test(line)) {
      if (items !== undefined) return fail(`pyproject.toml line ${i + 1}: duplicate dependencies key`);
      const array = parseStringArray(text, offset + raw.indexOf('=') + 1, i + 1);
      if (!array.ok) return array;
      items = array.value.items;
      resumeAt = array.value.end;
    } else {
      openString = unclosedTripleQuote(line);
    }
  }
  return { ok: true, value: items ?? [] };
}

/** The table name of a `[name]` header line, or `undefined`. `[[array]]` tables get a name that never matches. */
function tableHeader(line: string): string | undefined {
  if (!line.startsWith('[')) return undefined;
  const close = line.indexOf(']');
  const after = line.slice(close + 1).trim();
  if (close === -1 || (after !== '' && !after.startsWith('#') && after !== ']')) return undefined;
  const name = line.slice(1, close).trim();
  return line.startsWith('[[') ? `[${name}` : name;
}

function unclosedTripleQuote(line: string): string {
  for (const delimiter of ['"""', "'''"]) {
    if (line.split(delimiter).length % 2 === 0) return delimiter;
  }
  return '';
}

/** Parses a TOML array of strings starting at `start`; `end` is the offset after `]`. */
function parseStringArray(text: string, start: number, firstLine: number): ParseResult<{ items: ArrayItem[]; end: number }> {
  const items: ArrayItem[] = [];
  let line = firstLine;
  let i = start;
  const skipBlank = (): void => {
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === '#') {
        while (i + 1 < text.length && text[i + 1] !== '\n') i++;
      } else if (ch === '\n') {
        line++;
      } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
        break;
      }
    }
  };
  const error = (message: string): ParseResult<never> => fail(`pyproject.toml line ${line}: ${message}`);
  skipBlank();
  if (text[i] !== '[') return error('dependencies is not an array');
  i++;
  for (;;) {
    skipBlank();
    if (i >= text.length) return fail(`pyproject.toml line ${firstLine}: unclosed dependencies array`);
    if (text[i] === ']') return { ok: true, value: { items, end: i + 1 } };
    const str = readTomlString(text, i);
    if (!str.ok) return error(str.error);
    items.push({ line, value: str.value.value });
    i = str.value.end;
    skipBlank();
    if (text[i] === ',') i++;
    else if (text[i] !== ']' && i < text.length) return error('expected "," or "]" in dependencies array');
  }
}

const ESCAPES: Readonly<Record<string, string>> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

/** Reads one single-line basic (`"…"`) or literal (`'…'`) TOML string starting at `start`. */
function readTomlString(text: string, start: number): ParseResult<{ value: string; end: number }> {
  const q = text[start];
  if (q !== '"' && q !== "'") return fail('dependencies items must be strings');
  if (text.startsWith(q.repeat(3), start)) return fail('multi-line strings are not supported');
  let value = '';
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === q) return { ok: true, value: { value, end: i + 1 } };
    if (ch === '\n') break;
    if (ch !== '\\' || q === "'") {
      value += ch;
      continue;
    }
    const esc = text[i + 1] ?? '';
    const width = esc === 'u' ? 4 : esc === 'U' ? 8 : 0;
    const hex = text.slice(i + 2, i + 2 + width);
    if (width > 0 && /^[0-9A-Fa-f]+$/.test(hex) && hex.length === width && Number.parseInt(hex, 16) <= 0x10ffff) {
      value += String.fromCodePoint(Number.parseInt(hex, 16));
    } else if (ESCAPES[esc] !== undefined) value += ESCAPES[esc];
    else return fail('invalid escape in string');
    i += 1 + width;
  }
  return fail('unterminated string');
}

/**
 * Compares two lists of requirements and lists every one whose spec or extras changed,
 * ordered by normalised name then marker. All changes get the given `section`.
 */
export function diffPythonRequirements(
  before: readonly PythonRequirement[],
  after: readonly PythonRequirement[],
  section: string,
): PythonDependencyChange[] {
  const old = byKey(before);
  const next = byKey(after);
  const keys = [...new Set([...old.keys(), ...next.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const changes: PythonDependencyChange[] = [];
  for (const key of keys) {
    const change = describeChange(section, old.get(key), next.get(key));
    if (change) changes.push(change);
  }
  return changes;
}

function byKey(requirements: readonly PythonRequirement[]): Map<string, PythonRequirement> {
  const map = new Map<string, PythonRequirement>();
  for (const req of requirements) {
    const key = requirementKey(req);
    if (!map.has(key)) map.set(key, req);
  }
  return map;
}

function describeChange(section: string, from?: PythonRequirement, to?: PythonRequirement): PythonDependencyChange | undefined {
  const req = to ?? from;
  if (req === undefined) return undefined;
  let kind: ChangeKind;
  if (from === undefined) kind = 'added';
  else if (to === undefined) kind = 'removed';
  else if (from.spec !== to.spec) kind = classifySpecs(from.spec, to.spec);
  else if (from.extras.join(',') !== to.extras.join(',')) kind = 'range';
  else return undefined;
  const fromVersion = from && lowestPythonVersion(from.spec);
  const toVersion = to && lowestPythonVersion(to.spec);
  return {
    name: req.name,
    section,
    from: from?.spec ?? null,
    to: to?.spec ?? null,
    kind,
    ...(fromVersion !== undefined && { fromVersion }),
    ...(toVersion !== undefined && { toVersion }),
    ...(req.marker !== undefined && { marker: req.marker }),
    ...(req.extras.length > 0 && { extras: req.extras }),
  };
}

function classifySpecs(from: string, to: string): ChangeKind {
  const low = specFloor(from);
  const high = specFloor(to);
  if (low === 'invalid' || high === 'invalid') return 'unknown';
  if (low === 'none' || high === 'none') return 'range';
  if (comparePep440(high.version, low.version) < 0) return 'downgrade';
  const kind = classifyPep440Bump(low.version, high.version);
  return kind === 'none' ? 'range' : kind;
}

/**
 * Diffs two requirements files given as text; `undefined` means the file does not exist.
 * `section` names the file in the result, for example `requirements-dev.txt`.
 */
export function diffRequirementsTxt(
  before: string | undefined,
  after: string | undefined,
  section: string = REQUIREMENTS_SECTION,
): ParseResult<PythonDependencyChange[]> {
  return diffTexts(before, after, parseRequirementsTxt, section);
}

/** Diffs the `[project]` `dependencies` of two `pyproject.toml` texts; `undefined` means the file does not exist. */
export function diffPyprojectToml(before: string | undefined, after: string | undefined): ParseResult<PythonDependencyChange[]> {
  return diffTexts(before, after, parsePyprojectDependencies, PYPROJECT_SECTION);
}

function diffTexts(
  before: string | undefined,
  after: string | undefined,
  parse: (text: string) => ParseResult<PythonManifest>,
  section: string,
): ParseResult<PythonDependencyChange[]> {
  const old = before === undefined ? undefined : parse(before);
  if (old && !old.ok) return fail(`old ${old.error}`);
  const next = after === undefined ? undefined : parse(after);
  if (next && !next.ok) return fail(`new ${next.error}`);
  return { ok: true, value: diffPythonRequirements(old?.value.requirements ?? [], next?.value.requirements ?? [], section) };
}
