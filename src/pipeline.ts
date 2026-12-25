import { err, ok, type Result } from 'forge-core';
import { detectUpgradePr, type PrFacts, type UpgradeDetection } from './bump/detect.ts';
import { verifyFixDiff, type AntiCheatReport } from './verify/anticheat.ts';

/**
 * Outcome of one I/O step: forge-core's `Result` with a plain-language error. The error often
 * comes from an API response or an exception, so treat it as untrusted before rendering it.
 */
export type StepResult<T> = Result<T, string>;

/** One upgraded package; a `DependencyChange` from `diffPackageJson` fits. */
export interface PipelineBump {
  readonly name: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly kind: string;
}

/** One diagnostic; `TscDiagnostic`, `TestFailure` and `PytestFailure` fit. */
export interface PipelineDiagnostic {
  readonly tool: string;
  readonly code: string | null;
  readonly message: string;
  readonly file: string | null;
  readonly line: number | null;
}

/** One rung of the fix ladder that was tried. */
export interface FixStep {
  readonly kind: 'recipe' | 'codemod' | 'agent';
  readonly name: string;
  readonly detail?: string;
  readonly outcome: 'applied' | 'failed' | 'refused';
}

/** One verification command and whether it passed. */
export interface CheckRun {
  readonly name: string;
  readonly command: string;
  readonly passed: boolean;
}

/** What the report step publishes: the bumps, diagnostics before and after, steps and checks. */
export interface PipelineReport {
  readonly bumps: readonly PipelineBump[];
  readonly before: readonly PipelineDiagnostic[];
  readonly after: readonly PipelineDiagnostic[];
  readonly steps: readonly FixStep[];
  readonly checks: readonly CheckRun[];
  readonly antiCheat?: AntiCheatReport;
}

/** State of the upgrade PR's checks on its head commit. */
export type CiState = 'failing' | 'passing' | 'pending';

/** What the upgrade-PR collector returns. All of it comes from GitHub and is untrusted. */
export interface UpgradePr {
  readonly facts: PrFacts;
  readonly ci: CiState;
  /** The version changes in the PR's manifests. */
  readonly bumps: readonly PipelineBump[];
}

/**
 * Gathers the inputs for one upgrade PR. `C` is the change context (changelogs, call sites);
 * the pipeline only passes it on to the fix ladder.
 */
export interface Collectors<C> {
  upgradePr(): Promise<StepResult<UpgradePr>>;
  /** Diagnostics parsed from the failing checks' logs. */
  failingLogs(pr: UpgradePr): Promise<StepResult<readonly PipelineDiagnostic[]>>;
  changeContext(pr: UpgradePr, diagnostics: readonly PipelineDiagnostic[]): Promise<StepResult<C>>;
}

/** What the fix ladder is given. */
export interface FixInput<C> {
  readonly pr: UpgradePr;
  readonly diagnostics: readonly PipelineDiagnostic[];
  readonly context: C;
}

/** What the fix ladder returns: the steps tried and, when one worked, its diff and checks. */
export interface FixAttempt {
  readonly steps: readonly FixStep[];
  /** Unified diff of the winning fix, or `null` when no step produced one. */
  readonly diff: string | null;
  /** Diagnostics left after the fix (all of them when there is no fix). */
  readonly after: readonly PipelineDiagnostic[];
  readonly checks: readonly CheckRun[];
}

/** The steps after collection. `verify` defaults to {@link verifyFixDiff}. */
export interface Steps<C> {
  fix(input: FixInput<C>): Promise<StepResult<FixAttempt>>;
  verify?(diff: string): StepResult<AntiCheatReport>;
  /** Publishes the report (commit, comment); called for every PR that reached the fix stage. */
  report(report: PipelineReport, fixed: boolean): Promise<StepResult<void>>;
}

/** Why a PR was left alone. */
export type SkipReason = 'not-upgrade' | 'checks-passing' | 'checks-pending';

/** A stage of {@link runPipeline}, used to say which one failed. */
export type Stage = 'detect' | 'diagnostics' | 'context' | 'fix' | 'verify' | 'report';

/** What {@link runPipeline} did with a PR it did not fail on. */
export type PipelineOutcome =
  | { readonly status: 'skipped'; readonly reason: SkipReason; readonly detection: UpgradeDetection | null }
  | { readonly status: 'reported'; readonly fixed: boolean; readonly report: PipelineReport };

/** A stage that failed, with its untrusted error text. */
export interface PipelineFailure {
  readonly stage: Stage;
  readonly error: string;
}

/** Outcome of {@link runPipeline}. */
export type PipelineResult = Result<PipelineOutcome, PipelineFailure>;

const MAX_ERROR_LENGTH = 500;

async function attempt<T>(stage: Stage, run: () => Promise<StepResult<T>> | StepResult<T>): Promise<Result<T, PipelineFailure>> {
  let result: StepResult<T>;
  try {
    result = await run();
  } catch (cause) {
    result = err(cause instanceof Error ? cause.message : String(cause));
  }
  return result.ok ? result : err({ stage, error: String(result.error).slice(0, MAX_ERROR_LENGTH) });
}

/**
 * Runs one upgrade PR through detect → diagnostics → context → fix → verify → report. A PR
 * that is not an upgrade, or whose checks are not failing, stops early with a reason. A fix
 * whose diff the anti-cheat verifier refuses is reported as not fixed. Collector and step
 * errors, including rejections, come back as a failure naming the stage.
 */
export async function runPipeline<C>(collectors: Collectors<C>, steps: Steps<C>): Promise<PipelineResult> {
  const pr = await attempt('detect', () => collectors.upgradePr());
  if (!pr.ok) return pr;
  const detected = detectUpgradePr(pr.value.facts);
  if (!detected.ok) return err({ stage: 'detect', error: detected.error });
  const detection = detected.value;
  if (!detection.isUpgrade) return ok({ status: 'skipped', reason: 'not-upgrade', detection });
  if (pr.value.ci !== 'failing') {
    return ok({ status: 'skipped', reason: pr.value.ci === 'passing' ? 'checks-passing' : 'checks-pending', detection });
  }

  const before = await attempt('diagnostics', () => collectors.failingLogs(pr.value));
  if (!before.ok) return before;
  const context = await attempt('context', () => collectors.changeContext(pr.value, before.value));
  if (!context.ok) return context;
  const fix = await attempt('fix', () => steps.fix({ pr: pr.value, diagnostics: before.value, context: context.value }));
  if (!fix.ok) return fix;

  let antiCheat: AntiCheatReport | undefined;
  if (fix.value.diff !== null) {
    const diff = fix.value.diff;
    const verified = await attempt('verify', () => (steps.verify ? steps.verify(diff) : verifyFixDiff(diff)));
    if (!verified.ok) return verified;
    antiCheat = verified.value;
  }

  const report: PipelineReport = {
    bumps: pr.value.bumps,
    before: before.value,
    after: fix.value.after,
    steps: fix.value.steps,
    checks: fix.value.checks,
    ...(antiCheat === undefined ? {} : { antiCheat }),
  };
  const fixed =
    fix.value.diff !== null &&
    antiCheat?.passed === true &&
    report.after.length === 0 &&
    report.checks.length > 0 &&
    report.checks.every((c) => c.passed);
  const published = await attempt('report', () => steps.report(report, fixed));
  if (!published.ok) return published;
  return ok({ status: 'reported', fixed, report });
}
