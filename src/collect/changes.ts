import { ok } from 'forge-core';
import type { HttpClient, HttpResponse } from 'forge-core/http';
import { extractChangelogSections } from '../changelog/extract.ts';
import { comparePep440, parsePep440 } from '../version/pep440.ts';
import { compareVersions, parseVersion } from '../version/semver.ts';
import type { StepResult } from '../pipeline.ts';

/** A bumped package to read change notes for. */
export interface ChangeRequest {
  readonly ecosystem: 'npm' | 'pypi';
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

/** One piece of change text. `body` is untrusted text from the package's repository. */
export interface ChangeEntry {
  readonly source: 'release' | 'changelog';
  /** Where the text was read, for the PR comment and the model prompt. */
  readonly url: string;
  readonly version: string;
  readonly title: string;
  readonly body: string;
}

/** Change notes for one package, or why there are none. */
export interface PackageChanges {
  readonly ecosystem: 'npm' | 'pypi';
  readonly name: string;
  /** `owner/repo` on github.com, when the registry metadata named one. */
  readonly repository: string | null;
  readonly status: 'found' | 'none' | 'skipped';
  /** Why nothing was found or the package was skipped. */
  readonly reason?: string;
  /** Newest first. */
  readonly entries: readonly ChangeEntry[];
  /** True when text past the per-package cap was dropped. */
  readonly truncated: boolean;
}

/** Options for {@link collectChanges}. */
export interface ChangesOptions {
  readonly http: HttpClient;
  /** GitHub token; sent only to `githubApi`. Optional (public repositories). */
  readonly token?: string;
  /** Defaults to `https://api.github.com`. */
  readonly githubApi?: string;
  /** Defaults to `https://registry.npmjs.org`. */
  readonly npmRegistry?: string;
  /** Defaults to `https://pypi.org`. */
  readonly pypiBase?: string;
  /** Characters of change text kept per package. Defaults to {@link MAX_CHANGE_TEXT}. */
  readonly maxTextPerPackage?: number;
}

/** Characters of release and changelog text kept per package. */
export const MAX_CHANGE_TEXT = 64 * 1024;
const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,200}[A-Za-z0-9])?$/;
const GH_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const DIR = /^[A-Za-z0-9_.@-]{1,100}(?:\/[A-Za-z0-9_.@-]{1,100}){0,9}$/;
// C0 and C1 controls except tab and newline, bidi marks, embeddings and isolates, line separators, BOM.
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;
/** First path segments of github.com pages that are not repositories (`/sponsors/x`, `/orgs/x`). */
const NOT_OWNERS = new Set(['about', 'apps', 'collections', 'enterprise', 'events', 'explore', 'features', 'login', 'marketplace', 'notifications', 'orgs', 'organizations', 'pricing', 'search', 'security', 'settings', 'site', 'sponsors', 'topics', 'trending', 'users']);
const REDIRECTS = new Set([301, 302, 307, 308]);
/** Redirects followed on the GitHub API (renamed or transferred repositories answer 301). */
const MAX_REDIRECTS = 2;

/**
 * Reads release notes and changelog sections for each bumped package. The source repository
 * comes from registry metadata of the new version (npm `repository`, PyPI `project_urls`) and
 * is used only when it normalises to `github.com/<owner>/<repo>`. GitHub releases whose tags
 * (`v1.2.3`, `1.2.3`, monorepo `name@1.2.3`) fall in `(from, to]` are kept; with none, the
 * `CHANGELOG.md` on the default branch is read through the changelog extractor, which reads
 * semver versions only (so a PyPI bump such as `1.9` to `2.0` gets no changelog). API
 * redirects, as for renamed repositories, are followed only within the GitHub API origin. All
 * text is untrusted, cut to `maxTextPerPackage` per package and tagged with its source URL.
 * Problems with one package are reported in its entry; the call itself does not fail.
 */
export async function collectChanges(requests: readonly ChangeRequest[], options: ChangesOptions): Promise<StepResult<PackageChanges[]>> {
  const out: PackageChanges[] = [];
  for (const request of requests) out.push(await collectOne(request, options));
  return ok(out);
}

async function collectOne(request: ChangeRequest, options: ChangesOptions): Promise<PackageChanges> {
  const base = { ecosystem: request.ecosystem, name: request.name };
  const skip = (reason: string, repository: string | null = null): PackageChanges => ({ ...base, repository, status: 'skipped', reason, entries: [], truncated: false });
  const order = versionOrder(request.ecosystem);
  const from = order.parse(request.from);
  const to = order.parse(request.to);
  if (from === null || to === null) return skip('from or to is not a valid version');
  if (order.compare(to, from) <= 0) return skip('to is not newer than from');

  const meta = await readRegistry(request, options);
  if (typeof meta === 'string') return skip(meta);
  const repo = meta.repository;
  if (repo === null) return skip('the registry names no github.com repository');
  const slug = `${repo.owner}/${repo.repo}`;
  const budget = new Budget(options.maxTextPerPackage ?? MAX_CHANGE_TEXT);

  const releases = await readReleases(request, repo, options, (v) => order.compare(v, from) > 0 && order.compare(v, to) <= 0, order);
  if (typeof releases === 'string') return skip(releases, slug);
  const entries: ChangeEntry[] = [];
  for (const r of releases) {
    const body = budget.take(r.body);
    if (body === null) break;
    entries.push({ source: 'release', url: r.url, version: r.version, title: clean(r.title).slice(0, 200), body });
  }
  if (entries.length > 0) return { ...base, repository: slug, status: 'found', entries, truncated: budget.truncated };
  if (!parseVersion(request.from).ok || !parseVersion(request.to).ok) {
    return { ...base, repository: slug, status: 'none', reason: 'no releases in range, and the changelog is read only for semver versions', entries: [], truncated: false };
  }

  const log = await readChangelog(repo, meta.directory, request, options);
  if (typeof log === 'string') return { ...base, repository: slug, status: 'none', reason: log, entries: [], truncated: false };
  for (const s of log.sections) {
    const body = budget.take(s.body);
    if (body === null) break;
    entries.push({ source: 'changelog', url: log.url, version: s.version, title: clean(s.heading).slice(0, 200), body });
  }
  if (entries.length === 0) return { ...base, repository: slug, status: 'none', reason: 'no release or changelog section in range', entries, truncated: false };
  return { ...base, repository: slug, status: 'found', entries, truncated: budget.truncated };
}

interface Order {
  parse(text: string): unknown;
  compare(a: unknown, b: unknown): number;
}

function versionOrder(ecosystem: 'npm' | 'pypi'): Order {
  if (ecosystem === 'npm') {
    return {
      parse: (t) => { const r = parseVersion(t); return r.ok ? r.value : null; },
      compare: (a, b) => compareVersions(a as never, b as never),
    };
  }
  return {
    parse: (t) => { const r = parsePep440(t); return r.ok ? r.value : null; },
    compare: (a, b) => comparePep440(a as never, b as never),
  };
}

/** Keeps a running character budget for one package. */
class Budget {
  readonly #max: number;
  #used = 0;
  truncated = false;
  constructor(max: number) {
    this.#max = max;
  }
  /** The text cut to what is left, or `null` when nothing is left. */
  take(raw: string): string | null {
    const text = clean(raw);
    const left = this.#max - this.#used;
    if (left <= 0) {
      this.truncated = true;
      return null;
    }
    if (text.length > left) {
      this.truncated = true;
      this.#used = this.#max;
      return `${text.slice(0, left)}…`;
    }
    this.#used += text.length;
    return text;
  }
}

interface GitHubRepo {
  readonly owner: string;
  readonly repo: string;
}

/**
 * Normalises a repository URL from registry metadata to a github.com repository, or `null`.
 * Accepts `https`, `git+https`, `git`, `git+ssh` and `git@github.com:` forms, `github:o/r`, and
 * (when `shorthand` is set, as npm allows) a bare `o/r`. Other hosts give `null`.
 */
export function normaliseGitHubUrl(raw: unknown, shorthand = false): GitHubRepo | null {
  if (typeof raw !== 'string' || raw.length > 500) return null;
  let text = raw.trim();
  if (shorthand && /^[^:/@\s]+\/[^:/\s]+$/.test(text)) text = `github:${text}`;
  let path: string;
  const scp = /^git@github\.com:(.+)$/i.exec(text);
  if (scp) path = scp[1] ?? '';
  else if (/^github:/i.test(text)) path = text.slice('github:'.length);
  else {
    let url: URL;
    try {
      url = new URL(text.replace(/^git\+/i, ''));
    } catch {
      return null;
    }
    if (!['https:', 'http:', 'git:', 'ssh:'].includes(url.protocol)) return null;
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') return null;
    if (url.port !== '') return null;
    path = url.pathname.replace(/^\/+/, '');
  }
  const [owner, rawRepo] = path.split(/[/#?]/);
  const repo = (rawRepo ?? '').replace(/\.git$/i, '');
  if (!owner || !GH_PART.test(owner) || !GH_PART.test(repo) || repo === '.' || repo === '..') return null;
  if (NOT_OWNERS.has(owner.toLowerCase())) return null;
  return { owner, repo };
}

interface RegistryFacts {
  readonly repository: GitHubRepo | null;
  /** npm `repository.directory`, for monorepo changelogs. */
  readonly directory: string | null;
}

async function readRegistry(request: ChangeRequest, options: ChangesOptions): Promise<RegistryFacts | string> {
  if (request.ecosystem === 'npm') {
    if (!NPM_NAME.test(request.name) || request.name.length > 214) return 'not a valid npm package name';
    const base = (options.npmRegistry ?? 'https://registry.npmjs.org').replace(/\/+$/, '');
    const res = await readJson(registryGet(options.http, `${base}/${request.name.replace('/', '%2F')}/${encodeURIComponent(request.to)}`));
    if ('error' in res) return `registry: ${res.error}`;
    const repository = isRecord(res.value) ? res.value['repository'] : undefined;
    if (typeof repository === 'string') return { repository: normaliseGitHubUrl(repository, true), directory: null };
    if (isRecord(repository)) {
      const dir = typeof repository['directory'] === 'string' ? repository['directory'].replace(/^\.?\/+|\/+$/g, '') : '';
      return { repository: normaliseGitHubUrl(repository['url'], true), directory: DIR.test(dir) && !dir.split('/').some((p) => p === '..' || p === '.') ? dir : null };
    }
    return { repository: null, directory: null };
  }
  if (!PYPI_NAME.test(request.name)) return 'not a valid PyPI project name';
  const base = (options.pypiBase ?? 'https://pypi.org').replace(/\/+$/, '');
  const res = await readJson(registryGet(options.http, `${base}/pypi/${encodeURIComponent(request.name)}/${encodeURIComponent(request.to)}/json`));
  if ('error' in res) return `registry: ${res.error}`;
  const info = isRecord(res.value) && isRecord(res.value['info']) ? res.value['info'] : {};
  const urls = isRecord(info['project_urls']) ? Object.entries(info['project_urls']) : [];
  // Source-like labels first, then the rest (Homepage, Documentation), then the legacy home_page.
  const ranked = [
    ...urls.filter(([k]) => /source|repo|code|github/i.test(k)),
    ...urls.filter(([k]) => !/source|repo|code|github/i.test(k)),
    ['home_page', info['home_page']] as const,
  ];
  for (const [, url] of ranked) {
    const repo = normaliseGitHubUrl(url);
    if (repo !== null) return { repository: repo, directory: null };
  }
  return { repository: null, directory: null };
}

interface Release {
  readonly version: string;
  readonly title: string;
  readonly body: string;
  readonly url: string;
}

const MAX_RELEASE_PAGES = 3;

async function readReleases(request: ChangeRequest, repo: GitHubRepo, options: ChangesOptions, inRange: (v: unknown) => boolean, order: Order): Promise<Release[] | string> {
  const api = (options.githubApi ?? 'https://api.github.com').replace(/\/+$/, '');
  const found: { parsed: unknown; release: Release }[] = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const url = `${api}/repos/${repo.owner}/${repo.repo}/releases?per_page=100&page=${page}`;
    const res = await readJson(githubGet(options.http, api, url, githubHeaders(options.token)));
    if ('error' in res && res.error === 'HTTP 404') break;
    if ('error' in res) return `releases: ${res.error}`;
    const list = res.value;
    if (!Array.isArray(list)) return 'releases: unexpected body';
    for (const raw of list) {
      if (!isRecord(raw) || raw['draft'] === true || typeof raw['tag_name'] !== 'string') continue;
      const version = tagVersion(raw['tag_name'], request.name);
      if (version === null) continue;
      const parsed = order.parse(version);
      if (parsed === null || !inRange(parsed)) continue;
      const own = `https://github.com/${repo.owner}/${repo.repo}/releases/`;
      const html = typeof raw['html_url'] === 'string' && raw['html_url'].startsWith(own) ? raw['html_url'] : `${own}tag/${encodeURIComponent(raw['tag_name'])}`;
      found.push({
        parsed,
        release: {
          version,
          title: typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : raw['tag_name'],
          body: typeof raw['body'] === 'string' ? raw['body'] : '',
          url: html,
        },
      });
    }
    if (list.length < 100) break;
  }
  found.sort((a, b) => order.compare(b.parsed, a.parsed));
  return found.map((f) => f.release);
}

/**
 * The version in a release tag: `v1.2.3`, `1.2.3`, or `name@1.2.3` / `name@v1.2.3` where
 * `name` is the package (monorepo tags for other packages give `null`).
 */
export function tagVersion(tag: string, packageName: string): string | null {
  if (tag.length > 300) return null;
  const at = tag.lastIndexOf('@');
  let version = tag;
  if (at > 0) {
    if (tag.slice(0, at).toLowerCase() !== packageName.toLowerCase()) return null;
    version = tag.slice(at + 1);
  }
  version = version.replace(/^v/i, '');
  return /^\d/.test(version) ? version : null;
}

async function readChangelog(repo: GitHubRepo, directory: string | null, request: ChangeRequest, options: ChangesOptions): Promise<{ sections: readonly { version: string; heading: string; body: string }[]; url: string } | string> {
  const api = (options.githubApi ?? 'https://api.github.com').replace(/\/+$/, '');
  const paths = directory === null ? ['CHANGELOG.md'] : [`${directory}/CHANGELOG.md`, 'CHANGELOG.md'];
  for (const path of paths) {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const url = `${api}/repos/${repo.owner}/${repo.repo}/contents/${encoded}`;
    const res = await githubGet(options.http, api, url, { ...githubHeaders(options.token), accept: 'application/vnd.github.raw+json' });
    if (!res.ok) return `changelog: ${res.error.message}`;
    if (res.value.status === 404) continue;
    if (res.value.status !== 200) return `changelog: HTTP ${res.value.status}`;
    const sections = extractChangelogSections(res.value.body, request.from, request.to);
    if (!sections.ok) return `changelog: ${sections.error}`;
    return { sections: sections.value.sections, url: `https://github.com/${repo.owner}/${repo.repo}/blob/HEAD/${encoded}` };
  }
  return 'no releases in range and no CHANGELOG.md';
}

function githubHeaders(token: string | undefined): Record<string, string> {
  return {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'bumpfix',
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  };
}

type Pending = ReturnType<HttpClient['request']>;

function registryGet(http: HttpClient, url: string): Pending {
  return http.request({ method: 'GET', url, headers: { accept: 'application/json', 'user-agent': 'bumpfix' } });
}

/**
 * GET on the GitHub API, following up to {@link MAX_REDIRECTS} redirects whose target is on the
 * API's own origin (so the token stays there). Any other redirect is returned as it is.
 */
async function githubGet(http: HttpClient, api: string, url: string, headers: Record<string, string>): Pending {
  const origin = new URL(api).origin;
  let target = url;
  for (let hop = 0; ; hop++) {
    const res = await http.request({ method: 'GET', url: target, headers });
    if (!res.ok || !REDIRECTS.has(res.value.status) || hop === MAX_REDIRECTS) return res;
    let next: URL;
    try {
      next = new URL(res.value.headers['location'] ?? '', target);
    } catch {
      return res;
    }
    if (next.origin !== origin) return res;
    target = next.href;
  }
}

/** Awaits a GET and parses JSON; `error` is the problem ("HTTP 404", a transport error). */
async function readJson(pending: Pending): Promise<{ readonly error: string } | { readonly value: unknown }> {
  const res = await pending;
  if (!res.ok) return { error: res.error.message };
  const response: HttpResponse = res.value;
  if (response.status !== 200) return { error: `HTTP ${response.status}` };
  try {
    return { value: JSON.parse(response.body) as unknown };
  } catch {
    return { error: 'invalid JSON' };
  }
}

/** Removes control and bidi characters (keeps newlines and tabs) and `\r`. */
function clean(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(UNSAFE, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
