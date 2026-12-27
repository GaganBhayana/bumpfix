import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { http } from 'forge-core';
import { collectFailingLogs, keepTail, MAX_PARSED_LOG_BYTES, type FailingLogsOptions } from './logs.ts';

const { FakeHttpClient, createFetchClient, jsonResponse } = http;
const SHA = 'a'.repeat(40);
const API = 'https://api.github.com';
const RUNS = `${API}/repos/acme/web/commits/${SHA}/check-runs?filter=latest&per_page=100&page=1`;
const tscLog = readFileSync(new URL('../../test/fixtures/tsc/actions-plain.txt', import.meta.url), 'utf8');

function run(id: number, name: string, conclusion = 'failure', slug = 'github-actions', details?: string) {
  return {
    id,
    name,
    conclusion,
    app: { slug },
    details_url: details ?? `https://github.com/acme/web/actions/runs/99/job/${id}`,
  };
}

function signed(jobId: number): string {
  return `https://results-receiver.actions.githubusercontent.com/logs/${jobId}?sig=secret`;
}

/** Serves the check-run list, a redirect per job and the signed logs. */
function server(runs: unknown[], logs: Record<number, string>) {
  return new FakeHttpClient((req) => {
    if (req.url === RUNS) return jsonResponse(200, { total_count: runs.length, check_runs: runs });
    const job = /\/actions\/jobs\/(\d+)\/logs$/.exec(req.url);
    if (job) return { status: 302, headers: { location: signed(Number(job[1])) }, body: '' };
    const s = /\/logs\/(\d+)\?sig=secret$/.exec(req.url);
    const text = s ? logs[Number(s[1])] : undefined;
    if (text !== undefined) return { status: 200, headers: {}, body: text };
    return jsonResponse(404, { message: 'Not Found' });
  });
}

function opts(client: FailingLogsOptions['http'], extra: Partial<FailingLogsOptions> = {}): FailingLogsOptions {
  return { http: client, token: 'ghs_token', owner: 'acme', repo: 'web', headSha: SHA, ...extra };
}

test('one failed job: tsc diagnostics parsed from its log', async () => {
  const client = server([run(11, 'typecheck'), run(12, 'lint', 'success')], { 11: tscLog });
  const res = await collectFailingLogs(opts(client));
  assert.ok(res.ok);
  assert.deepEqual(
    res.value.diagnostics.map((d) => [d.code, d.file, d.line]),
    [
      ['TS2339', 'src/app/cookies.ts', 12],
      ['TS2322', 'src/server/router.ts', 40],
      ['TS2305', 'src/legacy/index.ts', 3],
    ],
  );
  assert.deepEqual(res.value.checks, [{ checkRunId: 11, name: 'typecheck', jobId: 11, status: 'read', truncated: false, diagnostics: 3 }]);
});

test('several jobs with overlapping diagnostics are de-duplicated by file, line and code', async () => {
  const extra = '2026-12-11T04:12:14.9Z ##[error]src/extra.ts(1,1): error TS2304: Cannot find name \'x\'.\n';
  const client = server([run(11, 'typecheck (node 20)'), run(12, 'typecheck (node 22)')], { 11: tscLog, 12: tscLog + extra });
  const res = await collectFailingLogs(opts(client));
  assert.ok(res.ok);
  assert.equal(res.value.diagnostics.length, 4);
  assert.equal(res.value.diagnostics[3]?.file, 'src/extra.ts');
  assert.deepEqual(res.value.checks.map((c) => c.diagnostics), [3, 4]);
});

test('an oversized log keeps its tail from a whole line', async () => {
  const filler = 'noise line\n'.repeat(5000);
  const client = server([run(11, 'typecheck')], { 11: filler + tscLog });
  const res = await collectFailingLogs(opts(client, { maxLogBytes: Buffer.byteLength(tscLog) + 5 }));
  assert.ok(res.ok);
  assert.equal(res.value.checks[0]?.truncated, true);
  assert.equal(res.value.diagnostics.length, 3);
  const tail = keepTail('héllo\nworld\n', 7);
  assert.deepEqual(tail, { text: 'world\n', truncated: true });
});

test('a check not run by Actions is reported as log unavailable, not guessed', async () => {
  const client = server([run(21, 'ci/circleci: test', 'failure', 'circleci-checks', 'https://circleci.com/x')], {});
  const res = await collectFailingLogs(opts(client));
  assert.ok(res.ok);
  assert.deepEqual(res.value.diagnostics, []);
  assert.equal(res.value.checks[0]?.status, 'unavailable');
  assert.match(res.value.checks[0]?.reason ?? '', /not run by GitHub Actions/);
  assert.equal(client.requests.length, 1);
});

test('the signed redirect is fetched without the GitHub token', async () => {
  const client = server([run(11, 'typecheck')], { 11: tscLog });
  const res = await collectFailingLogs(opts(client));
  assert.ok(res.ok);
  const [list, logs, download] = client.requests;
  assert.equal(list?.headers?.['authorization'], 'Bearer ghs_token');
  assert.equal(logs?.url, `${API}/repos/acme/web/actions/jobs/11/logs`);
  assert.equal(logs?.headers?.['authorization'], 'Bearer ghs_token');
  assert.equal(download?.url, signed(11));
  assert.equal(Object.keys(download?.headers ?? {}).some((h) => h.toLowerCase() === 'authorization'), false);
});

test('failures: expired log, non-https redirect, job cap, list errors and bad input', async () => {
  const expired = new FakeHttpClient([jsonResponse(200, { check_runs: [run(11, 'a')] }), jsonResponse(410, {})]);
  const r1 = await collectFailingLogs(opts(expired));
  assert.ok(r1.ok);
  assert.match(r1.value.checks[0]?.reason ?? '', /expired/);

  const plain = new FakeHttpClient([jsonResponse(200, { check_runs: [run(11, 'a')] }), { status: 302, headers: { location: 'http://evil.test/x' }, body: '' }]);
  const r2 = await collectFailingLogs(opts(plain));
  assert.ok(r2.ok);
  assert.match(r2.value.checks[0]?.reason ?? '', /not https/);
  assert.equal(plain.requests.length, 2);

  const capped = server([run(11, 'a'), run(12, 'b')], { 11: tscLog, 12: tscLog });
  const r3 = await collectFailingLogs(opts(capped, { maxJobs: 1 }));
  assert.ok(r3.ok);
  assert.deepEqual(r3.value.checks.map((c) => c.status), ['read', 'unavailable']);

  const denied = new FakeHttpClient([jsonResponse(403, { message: 'no' })]);
  const r4 = await collectFailingLogs(opts(denied));
  assert.equal(r4.ok, false);

  const bad = await collectFailingLogs(opts(new FakeHttpClient([]), { owner: '../x' }));
  assert.equal(bad.ok, false);
  const badSha = await collectFailingLogs(opts(new FakeHttpClient([]), { headSha: 'main' }));
  assert.equal(badSha.ok, false);
});

test('through the fetch client, a log over its response limit is unavailable unless the limit is raised', async () => {
  const log = 'noise line\n'.repeat(1_000_000) + tscLog; // about 11 MB, over the default 10 MB
  const fetchLog: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/check-runs')) return Response.json({ check_runs: [run(11, 'typecheck')] });
    if (url.includes('/actions/jobs/')) return new Response(null, { status: 302, headers: { location: signed(11) } });
    return new Response(log);
  };
  const capped = await collectFailingLogs(opts(createFetchClient({ fetch: fetchLog })));
  assert.ok(capped.ok);
  assert.equal(capped.value.checks[0]?.status, 'unavailable');
  assert.match(capped.value.checks[0]?.reason ?? '', /response body over 10485760 bytes/);
  assert.doesNotMatch(capped.value.checks[0]?.reason ?? '', /sig=/);

  const raised = await collectFailingLogs(opts(createFetchClient({ fetch: fetchLog, maxResponseBytes: 32 * 1024 * 1024 })));
  assert.ok(raised.ok);
  assert.deepEqual(raised.value.checks.map((c) => [c.status, c.truncated]), [['read', true]]);
  assert.equal(raised.value.diagnostics.length, 3);
});

test('caps that are not usable integers are programmer errors', async () => {
  const client = server([run(11, 'typecheck')], { 11: tscLog });
  for (const maxLogBytes of [0, -1, 1.5, Number.NaN, MAX_PARSED_LOG_BYTES + 1]) {
    await assert.rejects(collectFailingLogs(opts(client, { maxLogBytes })), RangeError);
  }
  for (const maxJobs of [-1, 2.5, Number.NaN]) {
    await assert.rejects(collectFailingLogs(opts(client, { maxJobs })), RangeError);
  }
  assert.equal(client.requests.length, 0);
  const atLimit = await collectFailingLogs(opts(client, { maxLogBytes: MAX_PARSED_LOG_BYTES, maxJobs: 0 }));
  assert.ok(atLimit.ok);
  assert.equal(atLimit.value.checks[0]?.status, 'unavailable');
});
