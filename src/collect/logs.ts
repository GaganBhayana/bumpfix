import { err, ok } from 'forge-core';
import type { HttpClient, HttpRequest, HttpResponse } from 'forge-core/http';
import { MAX_TEST_LOG_LENGTH, parseJestLog } from '../logs/jest.ts';
import { MAX_PYTEST_LOG_LENGTH, parsePytestLog } from '../logs/pytest.ts';
import { MAX_TSC_LOG_LENGTH, parseTscLog } from '../logs/tsc.ts';
import type { PipelineDiagnostic, StepResult } from '../pipeline.ts';

/** Options for {@link collectFailingLogs}. */
export interface FailingLogsOptions {
  /**
   * forge-core HTTP client; it does not follow redirects, which this module relies on. The
   * client reads each response whole before the tail is cut, so a log larger than its limit
   * (`createFetchClient`'s `maxResponseBytes`, 10 MB by default) is reported `unavailable`
   * rather than truncated. Raise that limit for repositories with very long job logs.
   */
  readonly http: HttpClient;
  /** Token with `checks: read` and `actions: read`. Sent only to `apiBase`. */
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  /** The PR's head commit. */
  readonly headSha: string;
  /** Defaults to `https://api.github.com`. */
  readonly apiBase?: string;
  /** Bytes kept from the end of each job log, at most {@link MAX_PARSED_LOG_BYTES}. Defaults to {@link MAX_JOB_LOG_BYTES}. */
  readonly maxLogBytes?: number;
  /** Most job logs downloaded. Defaults to {@link MAX_JOBS}. */
  readonly maxJobs?: number;
  /** Absolute checkout directory the parsers strip from paths. */
  readonly rootDir?: string;
}

/** What happened to one failed check run. All names come from GitHub and are untrusted. */
export interface CheckLog {
  readonly checkRunId: number;
  readonly name: string;
  /** The Actions job whose log was read, when the check was run by Actions. */
  readonly jobId: number | null;
  readonly status: 'read' | 'unavailable';
  /** Why no log was read; set when `status` is `unavailable`. */
  readonly reason?: string;
  /** True when only the tail of the log was kept. */
  readonly truncated: boolean;
  /** Diagnostics parsed from this log, before de-duplication across jobs. */
  readonly diagnostics: number;
}

/** Diagnostics from every failed job, de-duplicated by file, line and code, plus a line per check. */
export interface FailingLogs {
  readonly diagnostics: readonly PipelineDiagnostic[];
  readonly checks: readonly CheckLog[];
}

/** Bytes kept from the end of a job log (the failing step is near the end). */
export const MAX_JOB_LOG_BYTES = 2 * 1024 * 1024;
/** Most job logs downloaded per PR. */
export const MAX_JOBS = 20;
/** The largest `maxLogBytes`: every log parser refuses a longer log. */
export const MAX_PARSED_LOG_BYTES = Math.min(MAX_TSC_LOG_LENGTH, MAX_TEST_LOG_LENGTH, MAX_PYTEST_LOG_LENGTH);
const MAX_CHECK_PAGES = 5;
const FAILED = new Set(['failure', 'timed_out']);
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * Lists the failed check runs on the head commit, downloads the log of each GitHub Actions
 * job behind them and parses it with the tsc, Jest/Vitest and pytest parsers. The log URL
 * redirects to a signed URL on another host, which is fetched without the token. Only the
 * last `maxLogBytes` of each log are kept. Checks not run by Actions, and logs that cannot be
 * read, are listed as `unavailable` with a reason; nothing is guessed for them. Fails only
 * when the check runs cannot be listed. Throws a `RangeError` for a `maxLogBytes` that is not
 * an integer from 1 to {@link MAX_PARSED_LOG_BYTES}, or a `maxJobs` that is not a
 * non-negative integer.
 */
export async function collectFailingLogs(options: FailingLogsOptions): Promise<StepResult<FailingLogs>> {
  const { owner, repo, headSha } = options;
  if (!isName(owner) || !isName(repo)) return err('owner and repo must be GitHub names');
  if (!SHA.test(headSha)) return err('headSha must be a full lowercase commit SHA');
  const api = (options.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
  const maxLogBytes = options.maxLogBytes ?? MAX_JOB_LOG_BYTES;
  const maxJobs = options.maxJobs ?? MAX_JOBS;
  if (!Number.isSafeInteger(maxLogBytes) || maxLogBytes < 1 || maxLogBytes > MAX_PARSED_LOG_BYTES) {
    throw new RangeError(`maxLogBytes must be an integer from 1 to ${MAX_PARSED_LOG_BYTES}, got ${maxLogBytes}`);
  }
  if (!Number.isSafeInteger(maxJobs) || maxJobs < 0) throw new RangeError(`maxJobs must be a non-negative integer, got ${maxJobs}`);
  const get = (path: string): Promise<StepResult<HttpResponse>> => send(options.http, { method: 'GET', url: `${api}${path}`, headers: apiHeaders(options.token) });

  const runs = await listFailedRuns(get, `/repos/${owner}/${repo}/commits/${headSha}/check-runs`);
  if (!runs.ok) return runs;

  const checks: CheckLog[] = [];
  const diagnostics: PipelineDiagnostic[] = [];
  const seen = new Set<string>();
  let jobsRead = 0;
  for (const run of runs.value) {
    const base = { checkRunId: run.id, name: run.name };
    const jobId = actionsJobId(run, owner, repo);
    if (jobId === null) {
      checks.push({ ...base, jobId: null, status: 'unavailable', reason: 'log unavailable: not run by GitHub Actions', truncated: false, diagnostics: 0 });
      continue;
    }
    if (jobsRead >= maxJobs) {
      checks.push({ ...base, jobId, status: 'unavailable', reason: `log unavailable: more than ${maxJobs} failed jobs`, truncated: false, diagnostics: 0 });
      continue;
    }
    jobsRead++;
    const log = await downloadJobLog(options.http, get, `/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`);
    if (!log.ok) {
      checks.push({ ...base, jobId, status: 'unavailable', reason: `log unavailable: ${log.error}`, truncated: false, diagnostics: 0 });
      continue;
    }
    const { text, truncated } = keepTail(log.value, maxLogBytes);
    const found = parseLogDiagnostics(text, options.rootDir);
    checks.push({ ...base, jobId, status: 'read', truncated, diagnostics: found.length });
    for (const d of found) {
      const key = `${d.file ?? ''}\0${d.line ?? ''}\0${d.code ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      diagnostics.push(d);
    }
  }
  return ok({ diagnostics, checks });
}

interface CheckRunFacts {
  readonly id: number;
  readonly name: string;
  readonly appSlug: string | null;
  readonly detailsUrl: string | null;
}

async function listFailedRuns(get: (path: string) => Promise<StepResult<HttpResponse>>, path: string): Promise<StepResult<CheckRunFacts[]>> {
  const failed: CheckRunFacts[] = [];
  for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
    const res = await get(`${path}?filter=latest&per_page=100&page=${page}`);
    if (!res.ok) return res;
    if (res.value.status !== 200) return err(`listing check runs failed with HTTP ${res.value.status}`);
    const body = parseJson(res.value.body);
    const list = isRecord(body) && Array.isArray(body['check_runs']) ? body['check_runs'] : null;
    if (list === null) return err('listing check runs returned an unexpected body');
    for (const raw of list) {
      const run = readCheckRun(raw);
      if (run !== null) failed.push(run);
    }
    if (list.length < 100) break;
  }
  return ok(failed);
}

function readCheckRun(raw: unknown): CheckRunFacts | null {
  if (!isRecord(raw) || !FAILED.has(String(raw['conclusion']))) return null;
  const id = raw['id'];
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null;
  const app = raw['app'];
  const slug = isRecord(app) && typeof app['slug'] === 'string' ? app['slug'] : null;
  return {
    id,
    name: typeof raw['name'] === 'string' ? raw['name'].slice(0, 200) : '',
    appSlug: slug,
    detailsUrl: typeof raw['details_url'] === 'string' ? raw['details_url'] : null,
  };
}

/** The Actions job id: from a details URL in this repository, else the check run id (they are equal for Actions). */
function actionsJobId(run: CheckRunFacts, owner: string, repo: string): number | null {
  if (run.appSlug !== 'github-actions') return null;
  const prefix = `https://github.com/${owner}/${repo}/actions/runs/`.toLowerCase();
  const url = run.detailsUrl;
  if (url !== null && url.toLowerCase().startsWith(prefix)) {
    const m = /^\d{1,20}\/jobs?\/(\d{1,20})(?:[/?#]|$)/.exec(url.slice(prefix.length));
    const id = m ? Number(m[1]) : NaN;
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return run.id;
}

async function downloadJobLog(http: HttpClient, get: (path: string) => Promise<StepResult<HttpResponse>>, path: string): Promise<StepResult<string>> {
  const first = await get(path);
  if (!first.ok) return first;
  const { status, headers } = first.value;
  if (status === 200) return ok(first.value.body);
  if (status === 404 || status === 410) return err(`log not found or expired (HTTP ${status})`);
  if (status < 300 || status > 399) return err(`log request failed with HTTP ${status}`);
  const location = headers['location'];
  let target: URL;
  try {
    target = new URL(location ?? '');
  } catch {
    return err('log redirect has no valid location');
  }
  if (target.protocol !== 'https:') return err('log redirect is not https');
  // The signed URL carries its own credentials; the GitHub token never goes to another host.
  const second = await send(http, { method: 'GET', url: target.href, headers: { 'user-agent': 'bumpfix' } });
  if (!second.ok) return second;
  if (second.value.status !== 200) return err(`log download failed with HTTP ${second.value.status}`);
  return ok(second.value.body);
}

async function send(http: HttpClient, request: HttpRequest): Promise<StepResult<HttpResponse>> {
  const res = await http.request(request);
  return res.ok ? res : err(res.error.message);
}

function apiHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'bumpfix',
  };
}

/** Keeps the last `maxBytes` bytes of a log, starting at a whole line. */
export function keepTail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false };
  const tail = bytes.subarray(bytes.length - maxBytes).toString('utf8');
  const nl = tail.indexOf('\n');
  return { text: nl === -1 ? tail : tail.slice(nl + 1), truncated: true };
}

/**
 * Runs the tsc, Jest/Vitest and pytest parsers over one log and maps the results to pipeline
 * diagnostics, in that order and without de-duplicating. A parser that refuses the text (too
 * long) adds nothing; keep the text within {@link MAX_PARSED_LOG_BYTES}.
 */
export function parseLogDiagnostics(text: string, rootDir?: string): PipelineDiagnostic[] {
  const out: PipelineDiagnostic[] = [];
  const opts = rootDir === undefined ? {} : { rootDir };
  const tsc = parseTscLog(text);
  if (tsc.ok) for (const d of tsc.value.diagnostics) out.push({ tool: d.tool, code: d.code, message: d.message, file: d.file, line: d.line });
  const jest = parseJestLog(text, opts);
  if (jest.ok) for (const d of jest.value.failures) out.push({ tool: d.tool, code: d.code, message: d.message, file: d.file, line: d.line });
  const py = parsePytestLog(text, opts);
  if (py.ok) for (const d of py.value.failures) out.push({ tool: d.tool, code: d.code, message: d.message, file: d.file, line: d.line });
  return out;
}

function isName(value: string): boolean {
  return typeof value === 'string' && NAME.test(value) && value !== '.' && value !== '..';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
