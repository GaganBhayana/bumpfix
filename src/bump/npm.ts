import {
  classifyBump,
  compareVersions,
  formatVersion,
  parseRange,
  type BumpKind,
  type ParseResult,
  type Range,
  type SemVer,
} from '../version/semver.ts';

/** `package.json` sections that hold dependency specs, in report order. */
export const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** One of {@link DEPENDENCY_SECTIONS}. */
export type DependencySection = (typeof DEPENDENCY_SECTIONS)[number];

/**
 * What happened to one dependency:
 * - `added` / `removed`: the package appeared in or left the section;
 * - `major` / `minor` / `patch` / `prerelease`: the lowest version the spec allows moved up;
 * - `downgrade`: it moved down;
 * - `range`: the spec changed but its lowest version did not (`^1.2.3` → `~1.2.3`), or a spec
 *   allows any version (`*`), so there is no version to compare;
 * - `unknown`: a spec is not a semver range (a tag, URL, `git+…`, `workspace:`, `file:`), or uses
 *   a range form the parser does not support yet (hyphen ranges such as `1.2.3 - 2.0.0`).
 */
export type ChangeKind = Exclude<BumpKind, 'none'> | 'added' | 'removed' | 'downgrade' | 'range' | 'unknown';

/** A dependency whose spec differs between the old and the new `package.json`. */
export interface DependencyChange {
  readonly name: string;
  readonly section: DependencySection;
  /** Spec before the change, as written; `null` when added. */
  readonly from: string | null;
  /** Spec after the change, as written; `null` when removed. */
  readonly to: string | null;
  readonly kind: ChangeKind;
  /** Lowest version `from` allows, when it is a semver range. */
  readonly fromVersion?: string;
  /** Lowest version `to` allows, when it is a semver range. */
  readonly toVersion?: string;
}

/** Longest `package.json` text accepted by {@link diffPackageJsonText}. */
export const MAX_MANIFEST_LENGTH = 2 * 1024 * 1024;
/** npm's limit on package name length. */
const MAX_NAME_LENGTH = 214;

const fail = (error: string): ParseResult<never> => ({ ok: false, error });
const quote = (text: string): string => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text);

/**
 * Compares two parsed `package.json` values and lists every dependency whose spec
 * changed, ordered by section then name. Pass `null` or `undefined` for a manifest
 * that does not exist (a new or deleted file). A package that moves between sections
 * shows as `removed` from one and `added` to the other. Fails when a manifest or
 * section is not an object, or a spec is not a string.
 */
export function diffPackageJson(before: unknown, after: unknown): ParseResult<DependencyChange[]> {
  const old = readManifest(before, 'old');
  if (!old.ok) return old;
  const next = readManifest(after, 'new');
  if (!next.ok) return next;
  const changes: DependencyChange[] = [];
  for (const section of DEPENDENCY_SECTIONS) {
    const from = old.value.get(section) ?? new Map<string, string>();
    const to = next.value.get(section) ?? new Map<string, string>();
    const names = [...new Set([...from.keys(), ...to.keys()])].sort(byCodePoint);
    for (const name of names) {
      const change = describeChange(name, section, from.get(name), to.get(name));
      if (change) changes.push(change);
    }
  }
  return { ok: true, value: changes };
}

/** Like {@link diffPackageJson}, but parses the JSON text first. `undefined` means the file does not exist. */
export function diffPackageJsonText(before: string | undefined, after: string | undefined): ParseResult<DependencyChange[]> {
  const old = parseManifestText(before, 'old');
  if (!old.ok) return old;
  const next = parseManifestText(after, 'new');
  if (!next.ok) return next;
  return diffPackageJson(old.value, next.value);
}

/**
 * The lowest version a spec allows, or `undefined` when it is not a semver range,
 * has no lower bound (`<2.0.0`) or allows any version (`*`). A range that starts at
 * 0.0.0 but has an upper bound (`^0.0.0`, `0.0.x`) returns 0.0.0. For a `>` comparator
 * the bound itself is returned, which is close enough to classify a bump.
 */
export function lowestVersion(spec: string): SemVer | undefined {
  const range = specRange(spec);
  if (range === undefined) return undefined;
  let lowest: SemVer | undefined;
  for (const set of range.sets) {
    let floor: SemVer | undefined;
    let bounded = false;
    for (const { operator, version } of set) {
      if (operator === '<' || operator === '<=') {
        bounded = true;
        continue;
      }
      if (floor === undefined || compareVersions(version, floor) > 0) floor = version;
    }
    // `*`, `x` and `""` parse to a bare `>=0.0.0`: any version, so nothing to compare.
    if (floor === undefined || (isZero(floor) && !bounded)) return undefined;
    if (lowest === undefined || compareVersions(floor, lowest) < 0) lowest = floor;
  }
  return lowest;
}

type Manifest = Map<DependencySection, Map<string, string>>;

function readManifest(value: unknown, label: string): ParseResult<Manifest> {
  const manifest: Manifest = new Map();
  if (value === null || value === undefined) return { ok: true, value: manifest };
  if (!isPlainObject(value)) return fail(`${label} package.json is not a JSON object`);
  for (const section of DEPENDENCY_SECTIONS) {
    if (!Object.hasOwn(value, section) || value[section] === undefined) continue;
    const deps = value[section];
    if (!isPlainObject(deps)) return fail(`${label} package.json "${section}" is not an object`);
    const entries = new Map<string, string>();
    for (const [name, spec] of Object.entries(deps)) {
      if (name === '' || name.length > MAX_NAME_LENGTH) return fail(`${label} package.json "${section}" has an invalid package name ${quote(name)}`);
      if (typeof spec !== 'string') return fail(`${label} package.json "${section}" spec for ${quote(name)} is not a string`);
      entries.set(name, spec);
    }
    manifest.set(section, entries);
  }
  return { ok: true, value: manifest };
}

function parseManifestText(text: string | undefined, label: string): ParseResult<unknown> {
  if (text === undefined) return { ok: true, value: undefined };
  if (text.length > MAX_MANIFEST_LENGTH) return fail(`${label} package.json is longer than ${MAX_MANIFEST_LENGTH} characters`);
  try {
    return { ok: true, value: JSON.parse(text.replace(/^\uFEFF/, '')) as unknown };
  } catch {
    // The parser's message can quote the file, which is untrusted.
    return fail(`${label} package.json is not valid JSON`);
  }
}

function describeChange(
  name: string,
  section: DependencySection,
  from: string | undefined,
  to: string | undefined,
): DependencyChange | undefined {
  if (from === undefined && to === undefined) return undefined;
  if (from === undefined) return withVersions({ name, section, from: null, to: to ?? null, kind: 'added' });
  if (to === undefined) return withVersions({ name, section, from, to: null, kind: 'removed' });
  if (from.trim() === to.trim()) return undefined;
  return withVersions({ name, section, from, to, kind: classifySpecs(from, to) });
}

function classifySpecs(from: string, to: string): ChangeKind {
  if (splitAlias(from).target !== splitAlias(to).target) return 'unknown';
  if (specRange(from) === undefined || specRange(to) === undefined) return 'unknown';
  const low = lowestVersion(from);
  const high = lowestVersion(to);
  if (low === undefined || high === undefined) return 'range';
  if (compareVersions(high, low) < 0) return 'downgrade';
  const kind = classifyBump(low, high);
  return kind === 'none' ? 'range' : kind;
}

function withVersions(change: DependencyChange): DependencyChange {
  const fromVersion = change.from === null ? undefined : lowestVersion(change.from);
  const toVersion = change.to === null ? undefined : lowestVersion(change.to);
  return {
    ...change,
    ...(fromVersion !== undefined && { fromVersion: formatVersion(fromVersion) }),
    ...(toVersion !== undefined && { toVersion: formatVersion(toVersion) }),
  };
}

/** The semver range of a spec, looking inside `npm:other@range` aliases; `undefined` when there is none. */
function specRange(spec: string): Range | undefined {
  const { range: text } = splitAlias(spec);
  if (text === undefined) return undefined;
  const range = parseRange(text);
  return range.ok ? range.value : undefined;
}

/**
 * Splits `npm:other@range` (or `npm:@scope/other@range`) into the aliased package and
 * its range. A plain spec has target `''` and is its own range; an alias without a
 * range (`npm:other`) has no range.
 */
function splitAlias(spec: string): { readonly target: string; readonly range: string | undefined } {
  const trimmed = spec.trim();
  if (!trimmed.startsWith('npm:')) return { target: '', range: trimmed };
  const at = trimmed.indexOf('@', trimmed.startsWith('npm:@') ? 5 : 4);
  return at === -1 ? { target: trimmed.slice(4), range: undefined } : { target: trimmed.slice(4, at), range: trimmed.slice(at + 1) };
}

function isZero(v: SemVer): boolean {
  return v.major === 0 && v.minor === 0 && v.patch === 0 && v.prerelease.length === 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
