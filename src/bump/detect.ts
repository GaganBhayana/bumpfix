import type { ParseResult } from '../version/semver.ts';

/** What GitHub says about a pull request. All of it is untrusted. */
export interface PrFacts {
  /** The author's login, such as `renovate[bot]`, or the `app/renovate` form GraphQL uses. */
  readonly authorLogin: string;
  readonly title: string;
  /** Paths of every changed file, relative to the repository root. */
  readonly changedFiles: readonly string[];
}

/** A dependency bot BumpFix knows by its login. */
export type UpgradeBot = 'dependabot' | 'renovate';

/** What an upgrade title says moved. Fields are copied from the title as written. */
export interface TitleBump {
  /**
   * Whose title format matched: Dependabot titles start with "Bump" or read
   * "Update x requirement from a to b"; Renovate ones start with "Update", "Pin" or "Lock file".
   */
  readonly style: UpgradeBot;
  /** Package or group named by the title; `null` for titles such as "Lock file maintenance". */
  readonly name: string | null;
  /** True for a group or monorepo update ("Bump the dev group …", "Update react monorepo to v19"). */
  readonly group: boolean;
  /** Version or range before, when the title gives one (Dependabot only). */
  readonly from: string | null;
  /** Version or range after, when the title gives one ("v2", "^2", "2.1.0", ">=7,<9"). */
  readonly to: string | null;
}

/** The answer for one PR, with each signal reported on its own. */
export interface UpgradeDetection {
  /** True when only manifests and lockfiles changed and the author or the title points to an upgrade. */
  readonly isUpgrade: boolean;
  readonly author: UpgradeBot | null;
  readonly title: TitleBump | null;
  /** True when at least one file changed and every changed file is a manifest or lockfile. */
  readonly manifestsOnly: boolean;
  /** Changed files that are not manifests or lockfiles. */
  readonly otherFiles: number;
}

/** GitHub caps titles at 256 characters; longer input is not a real title. */
export const MAX_TITLE_LENGTH = 256;
/** GitHub's "list pull request files" endpoint returns at most 3,000 files. */
export const MAX_CHANGED_FILES = 3000;
const MAX_LOGIN_LENGTH = 100;
const MAX_PATH_LENGTH = 4096;

const BOT_LOGINS: ReadonlyMap<string, UpgradeBot> = new Map([
  ['dependabot[bot]', 'dependabot'],
  ['app/dependabot', 'dependabot'],
  ['renovate[bot]', 'renovate'],
  ['app/renovate', 'renovate'],
]);

const MANIFESTS = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb',
  'pyproject.toml', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'uv.lock', 'pdm.lock',
]);
const REQUIREMENTS = /^requirements[\w.-]*\.(?:txt|in)$/;

// Every pattern is anchored and its variable parts are `\S+` between literal spaces, so
// matching stays linear in the title length.
const PREFIX = /^(?:\[security\] )?(?:[a-z]+(?:\([^()\s]{1,40}\))?!?: )?/i;
const SUFFIX = /(?: \((?:major|minor|patch)\))?(?: \[security\])?$/i;
// Dependabot ends a title with the directory and, for a group that moved one dependency,
// the group: "… in /web in the npm_and_yarn group across 1 directory".
const IN_DIR_GROUP = String.raw`(?: in \S+)?(?: in the \S+ group(?: across \d+ director(?:y|ies))?)?$`;
const DEPENDABOT_ONE = new RegExp(String.raw`^bump (\S+) from (\S+) to (\S+)` + IN_DIR_GROUP, 'i');
const DEPENDABOT_RANGE = new RegExp(String.raw`^update (\S+) requirement from (\S+) to (\S+)` + IN_DIR_GROUP, 'i');
const DEPENDABOT_GROUP = /^bump the (\S+) group(?: .*)?$/i;
const DEPENDABOT_MANY = /^bump (\S+)(?:, \S+)* and \S+(?: in \S+)?$/i;
const RENOVATE_ONE = /^update (?:dependency |module )?(\S+)( monorepo| packages)?(?: action| docker tag| digest)? to (\S+)$/i;
const RENOVATE_GROUP = /^(?:update all (?:non-major )?dependencies|pin dependencies|lock file maintenance|update dependencies)$/i;

/**
 * Decides whether a PR is a dependency upgrade from three signals: a known bot author,
 * a Dependabot or Renovate style title, and a change that touches only manifests and
 * lockfiles. A PR is an upgrade when it touches only manifests and lockfiles and its
 * author or title points to one; a PR that also changes other files is mixed and is not.
 * A manual bump with a plain title has `manifestsOnly` set but `isUpgrade` false, so the
 * caller can confirm it with a manifest diff. Fails, without echoing the value, when a
 * field has the wrong type, is too long, or holds control or invisible characters.
 */
export function detectUpgradePr(pr: PrFacts): ParseResult<UpgradeDetection> {
  const checked = checkFacts(pr);
  if (checked) return { ok: false, error: checked };
  const author = BOT_LOGINS.get(pr.authorLogin.toLowerCase()) ?? null;
  const title = parseUpgradeTitle(pr.title);
  const otherFiles = pr.changedFiles.filter((path) => !isManifestPath(path)).length;
  const manifestsOnly = pr.changedFiles.length > 0 && otherFiles === 0;
  const isUpgrade = manifestsOnly && (author !== null || title !== null);
  return { ok: true, value: { isUpgrade, author, title, manifestsOnly, otherFiles } };
}

/** Reads a Dependabot or Renovate style upgrade title; `null` when it is not one. */
export function parseUpgradeTitle(title: string): TitleBump | null {
  if (title.length > MAX_TITLE_LENGTH) return null;
  const core = title.trim().replace(PREFIX, '').replace(SUFFIX, '');
  let m = DEPENDABOT_ONE.exec(core);
  if (m) return { style: 'dependabot', name: m[1]!, group: false, from: m[2]!, to: m[3]! };
  m = DEPENDABOT_RANGE.exec(core);
  if (m) return { style: 'dependabot', name: m[1]!, group: false, from: m[2]!, to: m[3]! };
  m = DEPENDABOT_GROUP.exec(core);
  if (m) return { style: 'dependabot', name: m[1]!, group: true, from: null, to: null };
  m = DEPENDABOT_MANY.exec(core);
  if (m) return { style: 'dependabot', name: null, group: true, from: null, to: null };
  m = RENOVATE_ONE.exec(core);
  if (m) return { style: 'renovate', name: m[1]!, group: m[2] !== undefined, from: null, to: m[3]! };
  if (RENOVATE_GROUP.test(core)) return { style: 'renovate', name: null, group: true, from: null, to: null };
  return null;
}

/**
 * True for an npm, Yarn, pnpm, Bun or Python manifest or lockfile at any depth, matched
 * on the exact file name: `requirements*.txt` / `.in`, any `.txt` or `.in` directly in a
 * `requirements/` folder, `pnpm-workspace.yaml` (where pnpm catalogs pin versions), and
 * the names in the BumpFix plan.
 */
export function isManifestPath(path: string): boolean {
  const parts = path.split('/');
  const name = parts[parts.length - 1] ?? '';
  if (MANIFESTS.has(name) || REQUIREMENTS.test(name)) return true;
  return parts.length > 1 && parts[parts.length - 2] === 'requirements' && /^[\w.-]+\.(?:txt|in)$/.test(name);
}

const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function checkFacts(pr: PrFacts): string | null {
  if (typeof pr !== 'object' || pr === null) return 'PR facts must be an object';
  const { authorLogin, title, changedFiles } = pr;
  if (typeof authorLogin !== 'string' || authorLogin.length > MAX_LOGIN_LENGTH || UNSAFE.test(authorLogin)) {
    return `authorLogin must be a login of at most ${MAX_LOGIN_LENGTH} printable characters`;
  }
  if (typeof title !== 'string' || title.length > MAX_TITLE_LENGTH || UNSAFE.test(title)) {
    return `title must be one line of at most ${MAX_TITLE_LENGTH} printable characters`;
  }
  if (!Array.isArray(changedFiles) || changedFiles.length > MAX_CHANGED_FILES) {
    return `changedFiles must be a list of at most ${MAX_CHANGED_FILES} paths`;
  }
  const bad = changedFiles.findIndex((p) => typeof p !== 'string' || p === '' || p.length > MAX_PATH_LENGTH || UNSAFE.test(p));
  return bad === -1 ? null : `changedFiles[${bad}] must be a non-empty printable path`;
}
