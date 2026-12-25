import type { AntiCheatReport } from './verify/anticheat.ts';

/** One upgraded package; a `DependencyChange` from `diffPackageJson` fits. */
export interface ReportBump {
  readonly name: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly kind: string;
  readonly section?: string;
}

/** One diagnostic; `TscDiagnostic`, `TestFailure` and `PytestFailure` fit. */
export interface ReportDiagnostic {
  readonly tool: string;
  readonly code: string | null;
  readonly message: string;
  readonly file: string | null;
  readonly line: number | null;
}

/** One rung of the fix ladder that was tried: a recipe (by id), a codemod or the agent. */
export interface ReportStep {
  readonly kind: 'recipe' | 'codemod' | 'agent';
  /** The recipe id or codemod name; `agent` for the agent step. */
  readonly name: string;
  /** A recipe title or a short note. */
  readonly detail?: string;
  readonly outcome: 'applied' | 'failed' | 'refused';
}

/** One verification command and whether it passed. */
export interface ReportCheck {
  readonly name: string;
  readonly command: string;
  readonly passed: boolean;
}

/** What {@link renderCommitMessage} and {@link renderPrComment} summarise. */
export interface FixReport {
  readonly bumps: readonly ReportBump[];
  readonly before: readonly ReportDiagnostic[];
  readonly after: readonly ReportDiagnostic[];
  readonly steps: readonly ReportStep[];
  readonly checks: readonly ReportCheck[];
  readonly antiCheat?: AntiCheatReport;
}

/** Marker on the first line of the PR comment, so the comment can be found and updated. */
export const REPORT_MARKER = '<!-- bumpfix:summary -->';
/** Most rows rendered per list or table; the rest are counted. */
export const MAX_REPORT_ROWS = 20;
/** Longest piece of untrusted text (message, name, command) rendered. */
export const MAX_REPORT_TEXT = 200;

// C0/C1 controls, DEL, line and paragraph separators, and bidi or zero-width format characters.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** Untrusted text as one short line: hidden characters removed, whitespace collapsed, capped. */
function oneLine(text: string, max = MAX_REPORT_TEXT): string {
  const flat = text.replace(/[\r\n\t]+/g, ' ').replace(HIDDEN, '').replace(/ {2,}/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Untrusted text as a Markdown code span, so it cannot add links, HTML, mentions or formatting. */
function code(text: string, inTable = false): string {
  const flat = oneLine(text);
  if (flat === '') return '—';
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  const span = `${fence}${pad}${flat}${pad}${fence}`;
  // In a table cell every pipe needs a backslash, and the backslashes before it must be odd in
  // number: an even run (`\\|`) reads as an escaped backslash and an unescaped pipe, which ends
  // the cell and the code span. An odd run of the text's own backslashes shows one extra.
  return inTable ? span.replace(/(\\*)\|/g, (_, run: string) => `${run}${run.length % 2 === 0 ? '' : '\\'}\\|`) : span;
}

/** True when every check ran and passed, no diagnostic is left and anti-cheat, if run, passed. */
export function isFixed(report: FixReport): boolean {
  return (
    report.checks.length > 0 &&
    report.checks.every((c) => c.passed) &&
    report.after.length === 0 &&
    report.antiCheat?.passed !== false
  );
}

const version = (spec: string | null): string => (spec === null ? '(none)' : spec);
const where = (d: ReportDiagnostic): string =>
  d.file === null ? '(no file)' : d.line === null ? d.file : `${d.file}:${d.line}`;

function more<T>(items: readonly T[]): { shown: readonly T[]; rest: number } {
  return { shown: items.slice(0, MAX_REPORT_ROWS), rest: Math.max(0, items.length - MAX_REPORT_ROWS) };
}

/**
 * Renders the fix commit's message: a conventional-commit subject naming the upgraded
 * packages, then a plain-text body with the bumps, diagnostic counts, steps and checks.
 */
export function renderCommitMessage(report: FixReport): string {
  const names = [...new Set(report.bumps.map((b) => oneLine(b.name, 60)))];
  let subject = `fix(deps): fix the build after upgrading ${names.join(', ') || 'dependencies'}`;
  if (subject.length > 72) subject = `fix(deps): fix the build after upgrading ${names.length} packages`;
  const lines = [subject, '', 'Upgrades:'];
  const bumps = more(report.bumps);
  for (const b of bumps.shown) {
    lines.push(`- ${oneLine(b.name)} ${oneLine(version(b.from))} -> ${oneLine(version(b.to))} (${oneLine(b.kind, 20)})`);
  }
  if (bumps.rest > 0) lines.push(`- and ${bumps.rest} more`);
  lines.push('', `Diagnostics: ${report.before.length} before, ${report.after.length} after.`, '', 'Steps:');
  if (report.steps.length === 0) lines.push('- none');
  const steps = more(report.steps);
  for (const s of steps.shown) lines.push(`- ${s.kind} ${oneLine(s.name)}: ${s.outcome}`);
  if (steps.rest > 0) lines.push(`- and ${steps.rest} more`);
  lines.push('', 'Checks:');
  if (report.checks.length === 0) lines.push('- none run');
  const checks = more(report.checks);
  for (const c of checks.shown) {
    lines.push(`- ${c.passed ? 'passed' : 'failed'}: ${oneLine(c.name, 60)} (${oneLine(c.command)})`);
  }
  if (checks.rest > 0) lines.push(`- and ${checks.rest} more`);
  lines.push('', 'Automated commit by BumpFix. It never merges; review before merging.');
  return `${lines.join('\n')}\n`;
}

function diagnosticList(title: string, diagnostics: readonly ReportDiagnostic[]): string[] {
  if (diagnostics.length === 0) return [];
  const { shown, rest } = more(diagnostics);
  const lines = ['', `<details><summary>${title} (${diagnostics.length})</summary>`, ''];
  for (const d of shown) {
    lines.push(`- ${code(where(d))} ${code(`${d.tool}${d.code === null ? '' : ` ${d.code}`}`)} ${code(d.message)}`);
  }
  if (rest > 0) lines.push(`- and ${rest} more`);
  lines.push('', '</details>');
  return lines;
}

function countsByTool(report: FixReport): string[] {
  const tools = [...new Set([...report.before, ...report.after].map((d) => oneLine(d.tool, 20)))].sort();
  const count = (list: readonly ReportDiagnostic[], tool: string): number =>
    list.filter((d) => oneLine(d.tool, 20) === tool).length;
  const rows = ['| Tool | Before | After |', '| --- | ---: | ---: |'];
  for (const tool of tools) rows.push(`| ${code(tool, true)} | ${count(report.before, tool)} | ${count(report.after, tool)} |`);
  return rows;
}

/**
 * Renders the sticky PR comment in Markdown: verdict, bump table, diagnostics before and
 * after, the fix steps tried, the checks run and any anti-cheat findings. Every value that
 * came from a log, manifest or recipe is shown as a code span, cut to one short line.
 */
export function renderPrComment(report: FixReport): string {
  const fixed = isFixed(report);
  const out = [REPORT_MARKER, `## BumpFix: ${fixed ? 'upgrade fixed' : 'upgrade not fixed'}`, ''];
  const bumps = more(report.bumps);
  out.push('| Package | From | To | Change |', '| --- | --- | --- | --- |');
  for (const b of bumps.shown) {
    out.push(`| ${code(b.name, true)} | ${code(version(b.from), true)} | ${code(version(b.to), true)} | ${code(b.kind, true)} |`);
  }
  if (bumps.rest > 0) out.push(`| and ${bumps.rest} more | | | |`);

  out.push('', '### Diagnostics', '');
  if (report.before.length + report.after.length === 0) out.push('No diagnostics were parsed from the failing checks.');
  else out.push(...countsByTool(report));
  out.push(...diagnosticList('Before the fix', report.before), ...diagnosticList('Still failing', report.after));

  out.push('', '### Steps', '');
  if (report.steps.length === 0) out.push('No fix step was tried.');
  const steps = more(report.steps);
  steps.shown.forEach((s, i) => {
    const detail = s.detail === undefined ? '' : ` ${code(s.detail)}`;
    out.push(`${i + 1}. ${s.kind} ${code(s.name)}${detail}: **${s.outcome}**`);
  });
  if (steps.rest > 0) out.push('', `and ${steps.rest} more`);

  out.push('', '### Checks', '');
  if (report.checks.length === 0) out.push('No checks were run.');
  else out.push('| Check | Command | Result |', '| --- | --- | --- |');
  const checks = more(report.checks);
  for (const c of checks.shown) {
    out.push(`| ${code(c.name, true)} | ${code(c.command, true)} | ${c.passed ? 'passed' : '**failed**'} |`);
  }
  if (checks.rest > 0) out.push(`| and ${checks.rest} more | | |`);

  const findings = report.antiCheat?.findings ?? [];
  if (findings.length > 0) {
    out.push('', '### Refused by anti-cheat', '');
    const shown = more(findings);
    for (const f of shown.shown) {
      const at = f.file === null ? '' : ` ${code(f.line === null ? f.file : `${f.file}:${f.line}`)}`;
      out.push(`- ${code(f.rule)}${at} ${code(f.message)}`);
    }
    if (shown.rest > 0) out.push(`- and ${shown.rest} more`);
  }
  out.push('', 'BumpFix never merges. Review the commit before merging.');
  return `${out.join('\n')}\n`;
}
