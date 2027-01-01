import { isAbsolute, join } from 'node:path';
import { err, ok } from 'forge-core';
import type { Runner } from 'forge-core/sandbox';
import { MAX_PARSED_LOG_BYTES, keepTail, parseLogDiagnostics } from '../collect/logs.ts';
import type { CheckRun, FixAttempt, FixInput, FixStep, PipelineBump, PipelineDiagnostic, StepResult } from '../pipeline.ts';
import { repoPath } from '../logs/paths.ts';
import { matchedDiagnostics, matchRecipes, type RecipeMatch } from '../recipes/match.ts';
import type { Recipe } from '../recipes/recipe.ts';
import { verifyFixDiff, type AntiCheatOptions, type AntiCheatReport } from '../verify/anticheat.ts';
import { applyCodemodRecipe } from './edits.ts';
import { copyGitOptions } from './workspace.ts';

/** A command the ladder runs to verify a fix, as an argument array (never through a shell). */
export interface CheckCommand {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * The repository's build, type-check and test commands used when the config names none.
 * `npx --no-install` so a missing TypeScript fails instead of installing the unrelated `tsc` package.
 */
export const DEFAULT_CHECKS: readonly CheckCommand[] = [
  { name: 'build', command: 'npm', args: ['run', 'build', '--if-present'] },
  { name: 'type-check', command: 'npx', args: ['--no-install', 'tsc', '--noEmit'] },
  { name: 'test', command: 'npm', args: ['test'] },
];

/** Failed attempts after which the ladder stops (PLAN: stop after 3 failed attempts). */
export const DEFAULT_MAX_ATTEMPTS = 3;
/** Default time limit for one check command: 10 minutes. */
export const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60_000;
/** Default cap on each of stdout and stderr per check command. */
export const DEFAULT_CHECK_OUTPUT_BYTES = 2 * 1024 * 1024;
/** Time limit for applying one patch. */
export const PATCH_TIMEOUT_MS = 60_000;

/** A scratch copy of the repository that one fix is applied to. */
export interface ScratchCopy {
  /**
   * Absolute path of the copy: a Git work tree with its own `.git` directory, staged as the
   * baseline, because `patch` recipes are applied with `git apply --index` there.
   */
  readonly dir: string;
  /** Unified diff of the copy against the repository as it was copied. */
  diff(): Promise<StepResult<string>>;
  /** Removes the copy. Called once per copy, whatever happened. */
  dispose(): Promise<void>;
}

/** Makes scratch copies; `createCopyWorkspace` is the real one. */
export interface Workspace {
  copy(): Promise<StepResult<ScratchCopy>>;
}

/** What a codemod is given besides the directory it edits. */
export interface CodemodInput {
  readonly bumps: readonly PipelineBump[];
  readonly diagnostics: readonly PipelineDiagnostic[];
}

/**
 * A built-in deterministic fix. It edits files under `dir` only, and only files Git tracks or
 * would add: an edit to an ignored file (under `node_modules/`, say) is not in the step's diff,
 * so the checks would pass on a change that is never reported or committed.
 */
export interface Codemod {
  readonly name: string;
  apply(dir: string, input: CodemodInput): Promise<StepResult<void>>;
}

/** Options for {@link runFixLadder}. */
export interface LadderOptions {
  readonly runner: Runner;
  readonly workspace: Workspace;
  /** Validated recipes (from `validateRecipe`); `patch` and `codemod` recipes are applied here. */
  readonly recipes?: readonly Recipe[];
  /** Absolute path of the recipe library that `patch` and `codemod` refs are relative to. Required with recipes. */
  readonly recipeLibrary?: string;
  /** Built-in codemods, tried after the recipes in the order given. */
  readonly codemods?: readonly Codemod[];
  /** Default {@link DEFAULT_CHECKS}. Must not be empty. */
  readonly checks?: readonly CheckCommand[];
  /** Default {@link DEFAULT_MAX_ATTEMPTS}. */
  readonly maxAttempts?: number;
  /** Default {@link DEFAULT_CHECK_TIMEOUT_MS}. */
  readonly checkTimeoutMs?: number;
  /** Default {@link DEFAULT_CHECK_OUTPUT_BYTES}. */
  readonly maxOutputBytes?: number;
  readonly antiCheat?: AntiCheatOptions;
}

/** One step of the ladder that was tried, with what it changed and what the checks said. */
export interface LadderAttempt {
  readonly step: FixStep;
  /** Diagnostics the step started from (the failing CI's). */
  readonly before: readonly PipelineDiagnostic[];
  /** Diagnostics from the check output, or `null` when the checks did not run. */
  readonly after: readonly PipelineDiagnostic[] | null;
  readonly checks: readonly CheckRun[];
  /** The step's diff, or `null` when it did not apply. */
  readonly diff: string | null;
  /** The anti-cheat verdict, or `null` when there was no diff to judge. */
  readonly antiCheat: AntiCheatReport | null;
}

/** A {@link FixAttempt} for the pipeline plus every attempt in order. */
export interface LadderResult extends FixAttempt {
  readonly attempts: readonly LadderAttempt[];
}

interface Candidate {
  readonly kind: 'recipe' | 'codemod';
  readonly name: string;
  /** When set, a failure to apply is a refusal (the step did not fit safely), not a failure. */
  readonly refuses?: boolean;
  apply(dir: string): Promise<StepResult<void>>;
}

interface Settings {
  readonly checks: readonly CheckCommand[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

/**
 * Tries fixes in order: matching `patch` and `codemod` recipes, then built-in codemods. Each is applied to a
 * fresh scratch copy, its diff checked by the anti-cheat verifier, then verified by running
 * the check commands in the copy through the runner (stopping at the first that fails). The
 * first step whose checks all pass and leave no diagnostics wins. Stops after `maxAttempts`
 * failed attempts. `instructions` recipes are left for the agent step. A `codemod` recipe's
 * literal edits are applied to the files named by the diagnostics its symptoms matched; one
 * that cannot be applied safely (an anchor found twice or nowhere, a path outside the
 * repository, an ignored file, an invalid codemod file) is refused and changes nothing.
 * Only a scratch copy that cannot be made is an error; a step that fails is recorded.
 */
export async function runFixLadder<C>(input: FixInput<C>, options: LadderOptions): Promise<StepResult<LadderResult>> {
  const settings = readSettings(options);
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  const candidates = buildCandidates(input, options);
  const steps: FixStep[] = [];
  const attempts: LadderAttempt[] = [];
  let failures = 0;
  for (const candidate of candidates) {
    if (failures >= maxAttempts) break;
    const scratch = await options.workspace.copy();
    if (!scratch.ok) return err(`could not make a scratch copy: ${scratch.error}`);
    let attempt: LadderAttempt;
    try {
      attempt = await tryCandidate(candidate, scratch.value, input.diagnostics, options, settings);
    } finally {
      await scratch.value.dispose().catch(() => undefined); // a copy left behind must not lose the result
    }
    attempts.push(attempt);
    steps.push(attempt.step);
    if (attempt.step.outcome === 'applied') {
      return ok({ steps, diff: attempt.diff, after: attempt.after ?? [], checks: attempt.checks, attempts });
    }
    failures++;
  }
  return ok({ steps, diff: null, after: input.diagnostics, checks: [], attempts });
}

/** {@link runFixLadder} with its options bound, shaped as the pipeline's `fix` step. */
export function createFixLadder<C>(options: LadderOptions): (input: FixInput<C>) => Promise<StepResult<LadderResult>> {
  return (input) => runFixLadder(input, options);
}

function readSettings(options: LadderOptions): Settings {
  const checks = options.checks ?? DEFAULT_CHECKS;
  if (checks.length === 0) throw new RangeError('checks must name at least one command');
  const timeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_CHECK_OUTPUT_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError(`checkTimeoutMs must be a positive integer, got ${timeoutMs}`);
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) throw new RangeError(`maxOutputBytes must be a positive integer, got ${maxOutputBytes}`);
  return { checks, timeoutMs, maxOutputBytes };
}

function buildCandidates<C>(input: FixInput<C>, options: LadderOptions): Candidate[] {
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const recipes = options.recipes ?? [];
  const library = options.recipeLibrary;
  if (recipes.length > 0 && (library === undefined || !isAbsolute(library))) throw new RangeError('recipeLibrary must be an absolute path when recipes are given');
  for (const bump of input.pr.bumps) {
    const matched = matchRecipes(recipes, bump, input.diagnostics);
    if (!matched.ok) continue; // a bump the matcher can't read (a Python version) has no npm recipes
    for (const match of matched.value) {
      const { recipe } = match;
      if (seen.has(recipe.id)) continue;
      seen.add(recipe.id);
      const fix = recipe.fix;
      if (fix.kind === 'instructions') continue;
      const ref = join(library as string, fix.ref);
      if (fix.kind === 'codemod') {
        const files = matchedFiles(match, input.diagnostics);
        candidates.push({ kind: 'recipe', name: recipe.id, refuses: true, apply: (dir) => applyCodemodRecipe(options.runner, dir, ref, files) });
        continue;
      }
      candidates.push({ kind: 'recipe', name: recipe.id, apply: (dir) => applyPatch(options.runner, dir, ref) });
    }
  }
  const codemodInput: CodemodInput = { bumps: input.pr.bumps, diagnostics: input.diagnostics };
  for (const codemod of options.codemods ?? []) {
    candidates.push({ kind: 'codemod', name: codemod.name, apply: (dir) => codemod.apply(dir, codemodInput) });
  }
  return candidates;
}

/**
 * The files named by every diagnostic the recipe's symptoms matched (not only the capped
 * evidence in `symptoms`), in order, without repeats. A GitHub runner checkout prefix is
 * removed, as tsc may print absolute paths; `checkEditTarget` still refuses any other
 * absolute path.
 */
function matchedFiles(match: RecipeMatch, diagnostics: readonly PipelineDiagnostic[]): string[] {
  const files = new Set<string>();
  for (const index of matchedDiagnostics(match, diagnostics)) {
    const raw = diagnostics[index]?.file;
    const file = raw ? repoPath(raw, null) : null;
    if (file) files.add(file);
  }
  return [...files];
}

/**
 * Applies a patch to the copy's work tree and index. `--index` matters: a patch that edits an
 * untracked ignored file fails (it is not in the index), and a file it creates under an ignored
 * path is staged, so every change the checks see is also in the step's diff.
 */
async function applyPatch(runner: Runner, dir: string, patch: string): Promise<StepResult<void>> {
  const args = [...copyGitOptions(dir), 'apply', '--index', '--whitespace=nowarn', '--', patch];
  const run = await runner.run('git', args, { cwd: dir, timeoutMs: PATCH_TIMEOUT_MS });
  if (!run.ok) return err(`git apply could not run (${run.error.code})`);
  return run.value.exitCode === 0 && !run.value.timedOut ? ok(undefined) : err('patch did not apply');
}

async function tryCandidate(
  candidate: Candidate,
  scratch: ScratchCopy,
  before: readonly PipelineDiagnostic[],
  options: LadderOptions,
  settings: Settings,
): Promise<LadderAttempt> {
  const base = { kind: candidate.kind, name: candidate.name };
  const none = { before, after: null, checks: [], diff: null, antiCheat: null };
  const failed = (detail: string): LadderAttempt => ({ ...none, step: { ...base, detail, outcome: 'failed' } });

  let applied: StepResult<void>;
  try {
    applied = await candidate.apply(scratch.dir);
  } catch (cause) {
    return failed(`did not apply: ${threw(cause)}`);
  }
  if (!applied.ok) {
    if (candidate.refuses) return { ...none, step: { ...base, detail: applied.error, outcome: 'refused' } };
    return failed(`did not apply: ${applied.error}`);
  }
  const diff = await guard(() => scratch.diff());
  if (!diff.ok) return failed(`no diff: ${diff.error}`);
  if (diff.value.trim() === '') return failed('made no changes');

  const verdict = verifyFixDiff(diff.value, options.antiCheat);
  if (!verdict.ok) return { ...none, diff: diff.value, step: { ...base, detail: `unreadable diff: ${verdict.error}`, outcome: 'refused' } };
  if (!verdict.value.passed) {
    const rules = [...new Set(verdict.value.findings.map((f) => f.rule))].join(', ');
    return { ...none, diff: diff.value, antiCheat: verdict.value, step: { ...base, detail: `anti-cheat: ${rules}`, outcome: 'refused' } };
  }

  const { checks, after } = await runChecks(options.runner, scratch.dir, settings);
  const passed = checks.every((c) => c.passed);
  const outcome = passed && after.length === 0 ? 'applied' : 'failed';
  const detail = passed ? (after.length === 0 ? undefined : 'checks passed but diagnostics remain') : `check failed: ${checks[checks.length - 1]?.name}`;
  return { before, after, checks, diff: diff.value, antiCheat: verdict.value, step: { ...base, ...(detail === undefined ? {} : { detail }), outcome } };
}

async function runChecks(
  runner: Runner,
  dir: string,
  settings: Settings,
): Promise<{ checks: CheckRun[]; after: PipelineDiagnostic[] }> {
  const checks: CheckRun[] = [];
  const after: PipelineDiagnostic[] = [];
  const seen = new Set<string>();
  for (const check of settings.checks) {
    const command = [check.command, ...check.args].join(' ');
    const run = await runner.run(check.command, check.args, {
      cwd: dir,
      env: { CI: 'true' },
      timeoutMs: settings.timeoutMs,
      maxOutputBytes: settings.maxOutputBytes,
    });
    const passed = run.ok && run.value.exitCode === 0 && !run.value.timedOut;
    checks.push({ name: check.name, command, passed });
    if (run.ok) {
      const { text } = keepTail(`${run.value.stdout}\n${run.value.stderr}`, MAX_PARSED_LOG_BYTES);
      // The checks run in the copy, so absolute paths in their output start with the copy's
      // directory, never the CI checkout's.
      for (const d of parseLogDiagnostics(text, dir)) {
        const key = `${d.tool}\0${d.file ?? ''}\0${d.line ?? ''}\0${d.code ?? ''}\0${d.message}`;
        if (!seen.has(key)) {
          seen.add(key);
          after.push(d);
        }
      }
    }
    if (!passed) break;
  }
  return { checks, after };
}

const threw = (cause: unknown): string => `threw: ${cause instanceof Error ? cause.name : typeof cause}`;

async function guard<T>(run: () => Promise<StepResult<T>>): Promise<StepResult<T>> {
  try {
    return await run();
  } catch (cause) {
    return err(threw(cause));
  }
}
