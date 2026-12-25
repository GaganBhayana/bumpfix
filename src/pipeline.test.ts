import { test } from 'node:test';
import assert from 'node:assert/strict';
import { err, ok } from 'forge-core';
import {
  runPipeline,
  type Collectors,
  type FixAttempt,
  type PipelineDiagnostic,
  type PipelineReport,
  type Steps,
  type UpgradePr,
} from './pipeline.ts';

const diagnostic: PipelineDiagnostic = {
  tool: 'tsc',
  code: 'TS2339',
  message: "Property 'get' does not exist on type 'Promise<ReadonlyRequestCookies>'.",
  file: 'app/page.tsx',
  line: 4,
};

const upgrade: UpgradePr = {
  facts: { authorLogin: 'renovate[bot]', title: 'Update dependency next to v15', changedFiles: ['package.json', 'package-lock.json'] },
  ci: 'failing',
  bumps: [{ name: 'next', from: '14.2.3', to: '15.0.0', kind: 'major' }],
};

const fixDiff = [
  'diff --git a/app/page.tsx b/app/page.tsx',
  '--- a/app/page.tsx',
  '+++ b/app/page.tsx',
  '@@ -4,1 +4,1 @@',
  "-  const theme = cookies().get('theme');",
  "+  const theme = (await cookies()).get('theme');",
  '',
].join('\n');

const goodFix: FixAttempt = {
  steps: [{ kind: 'recipe', name: 'next-14-to-15-async-request-apis', outcome: 'applied' }],
  diff: fixDiff,
  after: [],
  checks: [{ name: 'typecheck', command: 'npx tsc --noEmit', passed: true }],
};

interface Calls {
  stages: string[];
  reports: { report: PipelineReport; fixed: boolean }[];
}

function fakes(pr: UpgradePr, fix: FixAttempt = goodFix): { collectors: Collectors<string>; steps: Steps<string>; calls: Calls } {
  const calls: Calls = { stages: [], reports: [] };
  const collectors: Collectors<string> = {
    async upgradePr() {
      calls.stages.push('pr');
      return ok(pr);
    },
    async failingLogs() {
      calls.stages.push('logs');
      return ok([diagnostic]);
    },
    async changeContext(_pr, diagnostics) {
      calls.stages.push('context');
      return ok(`${diagnostics.length} diagnostics`);
    },
  };
  const steps: Steps<string> = {
    async fix(input) {
      calls.stages.push(`fix:${input.context}`);
      return ok(fix);
    },
    async report(report, fixed) {
      calls.stages.push('report');
      calls.reports.push({ report, fixed });
      return ok(undefined);
    },
  };
  return { collectors, steps, calls };
}

test('a red upgrade PR runs every stage and produces a fixed report', async () => {
  const { collectors, steps, calls } = fakes(upgrade);
  const result = await runPipeline(collectors, steps);
  assert.ok(result.ok);
  assert.equal(result.value.status, 'reported');
  assert.deepEqual(calls.stages, ['pr', 'logs', 'context', 'fix:1 diagnostics', 'report']);
  const [published] = calls.reports;
  assert.equal(published?.fixed, true);
  assert.deepEqual(published?.report.before, [diagnostic]);
  assert.deepEqual(published?.report.bumps, upgrade.bumps);
  assert.equal(published?.report.antiCheat?.passed, true);
});

test('a PR that is not an upgrade is skipped before any log is read', async () => {
  const pr: UpgradePr = { ...upgrade, facts: { authorLogin: 'alice', title: 'Add a feature', changedFiles: ['src/a.ts'] } };
  const { collectors, steps, calls } = fakes(pr);
  const result = await runPipeline(collectors, steps);
  assert.ok(result.ok);
  assert.equal(result.value.status, 'skipped');
  assert.equal(result.value.status === 'skipped' && result.value.reason, 'not-upgrade');
  assert.deepEqual(calls.stages, ['pr']);
});

test('a green or pending upgrade PR is skipped with a reason', async () => {
  for (const [ci, reason] of [
    ['passing', 'checks-passing'],
    ['pending', 'checks-pending'],
  ] as const) {
    const { collectors, steps, calls } = fakes({ ...upgrade, ci });
    const result = await runPipeline(collectors, steps);
    assert.ok(result.ok);
    assert.equal(result.value.status === 'skipped' && result.value.reason, reason);
    assert.deepEqual(calls.stages, ['pr']);
  }
});

test('a fix the anti-cheat verifier refuses is reported as not fixed', async () => {
  const cheat = fixDiff.replace("+  const theme = (await cookies()).get('theme');", '+  const theme = (cookies() as any).get(\'theme\');');
  const { collectors, steps, calls } = fakes(upgrade, { ...goodFix, diff: cheat });
  const result = await runPipeline(collectors, steps);
  assert.ok(result.ok);
  assert.equal(result.value.status === 'reported' && result.value.fixed, false);
  assert.equal(calls.reports[0]?.report.antiCheat?.findings[0]?.rule, 'any-added');
});

test('no fix found is reported as not fixed with the diagnostics left', async () => {
  const { collectors, steps, calls } = fakes(upgrade, { steps: [], diff: null, after: [diagnostic], checks: [] });
  const result = await runPipeline(collectors, steps);
  assert.ok(result.ok);
  assert.equal(result.value.status === 'reported' && result.value.fixed, false);
  assert.equal(calls.reports[0]?.report.antiCheat, undefined);
  assert.deepEqual(calls.reports[0]?.report.after, [diagnostic]);
});

test('a failed or rejecting stage comes back as a failure naming the stage', async () => {
  const failing = fakes(upgrade);
  failing.collectors.failingLogs = async () => err('job logs: 404');
  assert.deepEqual(await runPipeline(failing.collectors, failing.steps), { ok: false, error: { stage: 'diagnostics', error: 'job logs: 404' } });
  assert.deepEqual(failing.calls.stages, ['pr']);

  const throwing = fakes(upgrade);
  throwing.steps.fix = async () => {
    throw new Error('runner crashed');
  };
  assert.deepEqual(await runPipeline(throwing.collectors, throwing.steps), { ok: false, error: { stage: 'fix', error: 'runner crashed' } });
  assert.deepEqual(throwing.calls.reports, []);

  const huge = fakes(upgrade);
  huge.steps.report = async () => err('x'.repeat(5000));
  const result = await runPipeline(huge.collectors, huge.steps);
  assert.ok(!result.ok);
  assert.equal(result.error.stage, 'report');
  assert.equal(result.error.error.length, 500);
});

test('invalid PR facts fail at the detect stage', async () => {
  const { collectors, steps } = fakes({ ...upgrade, facts: { ...upgrade.facts, title: 'x'.repeat(10_000) } });
  const result = await runPipeline(collectors, steps);
  assert.ok(!result.ok);
  assert.equal(result.error.stage, 'detect');
});
