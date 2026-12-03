import { MAX_INPUT_LENGTH, type BumpKind, type ParseResult } from './semver.ts';

/**
 * A parsed PEP 440 version such as `2!1.4.0rc1.post2.dev3+local`. Python versions are
 * not semver: they can have any number of release segments, an epoch, and post and
 * dev releases, so they get their own ordering.
 */
export interface Pep440Version {
  readonly epoch: number;
  /** Release segments, for example `[1, 4, 0]`. Never empty. */
  readonly release: readonly number[];
  /** Pre-release, with the label normalised (`alpha` → `a`, `beta` → `b`, `c`/`pre`/`preview` → `rc`). */
  readonly pre?: { readonly label: 'a' | 'b' | 'rc'; readonly number: number };
  readonly post?: number;
  readonly dev?: number;
  /** Local version label after `+`, lowercased. Ignored when comparing. */
  readonly local?: string;
}

// The PEP 440 grammar (Appendix B), anchored, on lowercased input of bounded length.
const PEP440_RE =
  /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/;

const PRE_LABELS: Readonly<Record<string, 'a' | 'b' | 'rc'>> = {
  a: 'a',
  alpha: 'a',
  b: 'b',
  beta: 'b',
  c: 'rc',
  rc: 'rc',
  pre: 'rc',
  preview: 'rc',
};

const fail = (error: string): ParseResult<never> => ({ ok: false, error });

/** Parses a number, or `undefined` when it is above `Number.MAX_SAFE_INTEGER`. A missing number is 0. */
function toInt(text: string | undefined): number | undefined {
  const n = Number(text ?? '0');
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Parses a PEP 440 version, accepting the spellings PEP 440 normalises (`1.0-RC1`,
 * `v1.0`, `1.0.post-1`, `1.0-1`). Wildcards (`1.2.*`) are not versions and are rejected.
 */
export function parsePep440(text: string): ParseResult<Pep440Version> {
  const trimmed = text.trim().toLowerCase();
  if (trimmed.length > MAX_INPUT_LENGTH) return fail(`version longer than ${MAX_INPUT_LENGTH} characters`);
  const m = PEP440_RE.exec(trimmed);
  if (!m) return fail(`invalid PEP 440 version ${JSON.stringify(trimmed)}`);
  const [, epochText, releaseText = '', preLabel, preNum, postImplicit, postLabel, postNum, devLabel, devNum, local] = m;
  const numbers = [epochText, ...releaseText.split('.'), preNum, postImplicit ?? postNum, devNum].map(toInt);
  if (numbers.some((n) => n === undefined)) return fail(`version number too large in ${JSON.stringify(trimmed)}`);
  const release = releaseText.split('.').map((part) => Number(part));
  return {
    ok: true,
    value: {
      epoch: toInt(epochText) ?? 0,
      release,
      ...(preLabel !== undefined && { pre: { label: PRE_LABELS[preLabel] ?? 'rc', number: toInt(preNum) ?? 0 } }),
      ...((postImplicit !== undefined || postLabel !== undefined) && { post: toInt(postImplicit ?? postNum) ?? 0 }),
      ...(devLabel !== undefined && { dev: toInt(devNum) ?? 0 }),
      ...(local !== undefined && { local }),
    },
  };
}

const sign = (n: number): -1 | 0 | 1 => (n < 0 ? -1 : n > 0 ? 1 : 0);
const PRE_RANK = { a: 0, b: 1, rc: 2 } as const;

/** Index of the first release segment that differs (missing segments are 0), or -1. */
function firstReleaseDifference(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return i;
  }
  return -1;
}

/** Sort key for the parts after the release, as PEP 440 orders them: dev < pre < final < post. */
function suffixKey(v: Pep440Version): readonly number[] {
  // A bare dev release (`1.0.dev1`) sorts before every pre-release of the same release.
  const phase = v.pre ? PRE_RANK[v.pre.label] : v.post === undefined && v.dev !== undefined ? -1 : 3;
  return [phase, v.pre?.number ?? 0, v.post ?? -1, v.dev ?? Number.POSITIVE_INFINITY];
}

/** PEP 440 ordering: -1 if `a < b`, 0 if equal, 1 if `a > b`. Local labels are ignored. */
export function comparePep440(a: Pep440Version, b: Pep440Version): -1 | 0 | 1 {
  if (a.epoch !== b.epoch) return sign(a.epoch - b.epoch);
  const i = firstReleaseDifference(a.release, b.release);
  if (i !== -1) return sign((a.release[i] ?? 0) - (b.release[i] ?? 0));
  const [ka, kb] = [suffixKey(a), suffixKey(b)];
  for (let j = 0; j < ka.length; j++) {
    const x = ka[j] as number;
    const y = kb[j] as number;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Names how far a Python version moved, with the same kinds as semver's `classifyBump`:
 * an epoch or first release segment change is `major`, the second segment `minor`, any
 * later segment (`1.2.3.4` → `1.2.3.5`) or a post release `patch`, and a pre or dev
 * release change `prerelease`. Like `classifyBump`, it ignores direction.
 */
export function classifyPep440Bump(from: Pep440Version, to: Pep440Version): BumpKind {
  if (from.epoch !== to.epoch) return 'major';
  const i = firstReleaseDifference(from.release, to.release);
  if (i === 0) return 'major';
  if (i === 1) return 'minor';
  if (i > 1) return 'patch';
  const [kf, kt] = [suffixKey(from), suffixKey(to)];
  if (kf[0] !== kt[0] || kf[1] !== kt[1] || kf[3] !== kt[3]) return 'prerelease';
  return kf[2] === kt[2] ? 'none' : 'patch';
}
