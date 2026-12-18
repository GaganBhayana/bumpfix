import { compareVersions, formatVersion, parseVersion, type ParseResult, type SemVer } from '../version/semver.ts';

/** One version's part of a changelog. */
export interface ChangelogSection {
  /** The version from the heading, normalised by the semver module (`v2.0.0` → `2.0.0`). */
  readonly version: string;
  /** The heading text as written, without `#` marks or a setext underline. */
  readonly heading: string;
  /** The first `YYYY-MM-DD` date (month 01–12, day 01–31) in the heading after the version, or `null`. */
  readonly date: string | null;
  /** The heading's line, counting from 1. */
  readonly line: number;
  /**
   * The Markdown under the heading, sub-headings included, up to the next version heading or
   * the next other heading of the same or a higher level. Blank lines at both ends are removed;
   * longer bodies are cut and end in `…`.
   */
  readonly body: string;
  /** Items (list items or paragraphs, lines joined by a space) that announce a breaking change. */
  readonly breaking: readonly string[];
}

/** A requested bound of the version range. */
export type ChangelogBound = 'from' | 'to';

/** The sections of a changelog between two versions. */
export interface ChangelogSections {
  /** Sections for versions in `(from, to]`, newest first by semver order, whatever the file order. */
  readonly sections: readonly ChangelogSection[];
  /** The bounds with no heading of their own in the changelog; the other sections are still returned. */
  readonly missing: readonly ChangelogBound[];
  /** True when more than {@link MAX_CHANGELOG_SECTIONS} sections matched and the oldest were dropped. */
  readonly truncated: boolean;
}

/** Longest changelog accepted, in UTF-16 units. */
export const MAX_CHANGELOG_LENGTH = 4 * 1024 * 1024;
/** Most sections returned from one changelog. */
export const MAX_CHANGELOG_SECTIONS = 500;
/** Longest section body kept. */
export const MAX_SECTION_LENGTH = 64 * 1024;
/** Most breaking items kept per section. */
export const MAX_BREAKING_ITEMS = 100;
const MAX_ITEM_LENGTH = 2000;
const MAX_HEADING_LENGTH = 1000;

// Line kinds found by the first pass.
const TEXT = 0;
const CODE = 1; // inside a fenced code block or an HTML comment, fences and comment marks included
const HEADING = 2;
const UNDERLINE = 3; // a setext heading's `===` or `---` line

// Every pattern is anchored or has bounded repetition, so each runs in time linear in the line.
const ATX_OPEN = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const COMMENT_OPEN = /^ {0,3}<!--/;
const SETEXT_UNDERLINE = /^ {0,3}(?:(=+)|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+([\s\S]*))?$/;
const NOT_PARAGRAPH = /^(?: {4}|\t|[ ]{0,3}(?:>|<|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)))/;
const BOLD_LABEL = /^(\*\*|__)(.+?)\1:?$/;
const LINK_REFERENCE = /^ {0,3}\[[^\]]{1,999}\]:[ \t]*\S/;
const ANCHOR = /^<a\s[^<>]{0,1000}>\s{0,10}<\/a>\s*/i;
const ANCHOR_LINE = /^ {0,3}<a\s[^<>]{0,1000}>\s{0,10}<\/a>\s*$/i;
const SMALL_OPEN = /^<small>\s{0,10}/i; // conventional-changelog's patch headings: `<small>2.4.1 (date)</small>`
const VERSION_START = /^(?:(?:version|release)\s{1,10})?(\[)?[vV]?(\d{1,20}\.\d{1,20}\.\d{1,20}(?:-[0-9A-Za-z.-]{1,256})?(?:\+[0-9A-Za-z.-]{1,256})?)/i;
const AFTER_VERSION = /[\s(,;:/|\-–—]/;
const DATE = /(?<!\d)(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?!\d)/;
const BREAKING_TITLE = /breaking/i;
const NON_BREAKING_TITLE = /non[- ]?breaking/i;
const MAJOR_CHANGES_TITLE = /^major changes?:?$/i; // Changesets
const BREAKING_MARKERS = [
  /\bBREAKING[ -]CHANGES?\b/,
  /\bBREAKING ?:/,
  /^breaking(?:[ -]changes?)? ?:/i,
  /\[BREAKING\]|\(BREAKING\)/i,
  /(\*\*|__)breaking(?:[ -]changes?)?:?\1/i,
  /(?:^|[\s(\[*`])(?:feat|fix|refactor|perf|chore|build|ci|docs|style|test|revert|deps)(?:\([^()\n]{0,100}\))?!:/i,
  /^(?:💥|:boom:)/u,
];

/**
 * Extracts the sections of a CHANGELOG.md for versions in `(from, to]`, by semver order
 * (prereleases included, build metadata ignored). Version headings may be ATX (`#` to
 * `######`) or setext (`2.0.0` over `=====` or `-----`), at mixed levels, in the forms
 * `2.0.0`, `v2.0.0`, `[2.0.0] - 2024-01-01`, `[2.0.0](https://…) (2024-01-01)`, `[2.0.0][ref]`,
 * `2.0.0 (2024-01-01)` and `Version 2.0.0`, optionally after an `<a name>` anchor or in
 * conventional-changelog's `<small>` (`<small>2.0.1 (2024-01-01)</small>`). Other
 * headings (`[Unreleased]`, `Changelog`, `2.x`, `pkg@2.0.0`) are not versions; headings in
 * fenced code blocks and HTML comments are ignored. When a version appears twice, the first
 * heading wins. Breaking items are those under a sub-heading or bold label naming breaking
 * changes (or Changesets' `Major Changes`), and those containing `BREAKING CHANGE`,
 * `BREAKING:`, `**Breaking**` or a conventional `feat!:`. Fails for invalid versions, `from`
 * greater than `to`, or a changelog over {@link MAX_CHANGELOG_LENGTH} characters; bounds
 * with no heading are reported in `missing`.
 */
export function extractChangelogSections(text: string, from: string, to: string): ParseResult<ChangelogSections> {
  if (typeof text !== 'string') return { ok: false, error: 'the changelog must be a string' };
  if (typeof from !== 'string' || typeof to !== 'string') return { ok: false, error: 'from and to must be strings' };
  if (text.length > MAX_CHANGELOG_LENGTH) {
    return { ok: false, error: `the changelog is longer than ${MAX_CHANGELOG_LENGTH} characters` };
  }
  const low = parseVersion(from);
  if (!low.ok) return { ok: false, error: `from: ${low.error}` };
  const high = parseVersion(to);
  if (!high.ok) return { ok: false, error: `to: ${high.error}` };
  if (compareVersions(low.value, high.value) > 0) {
    return { ok: false, error: `from ${formatVersion(low.value)} is greater than to ${formatVersion(high.value)}` };
  }
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\r|\n/);
  const { kinds, headings } = scanLines(lines);
  const found = new Set<ChangelogBound>();
  const seen = new Set<string>();
  const matched: { version: SemVer; section: ChangelogSection }[] = [];
  for (let h = 0; h < headings.length; h++) {
    const head = headings[h]!;
    const version = head.version;
    if (!version) continue;
    const end = sectionEnd(headings, h, lines.length);
    const key = formatVersion({ ...version, build: [] });
    if (seen.has(key)) continue;
    seen.add(key);
    if (compareVersions(version, low.value) === 0) found.add('from');
    if (compareVersions(version, high.value) === 0) found.add('to');
    if (compareVersions(version, low.value) <= 0 || compareVersions(version, high.value) > 0) continue;
    const start = head.index + (kinds[head.index + 1] === UNDERLINE ? 2 : 1);
    const section: ChangelogSection = {
      version: formatVersion(version),
      heading: cut(head.text, MAX_HEADING_LENGTH),
      date: head.date,
      line: head.index + 1,
      body: sectionBody(lines, start, end, end === lines.length),
      breaking: findBreaking(lines, kinds, headings, h, start, end),
    };
    matched.push({ version, section });
  }
  matched.sort((a, b) => compareVersions(b.version, a.version));
  const missing = (['from', 'to'] as const).filter((bound) => !found.has(bound));
  return {
    ok: true,
    value: {
      sections: matched.slice(0, MAX_CHANGELOG_SECTIONS).map((m) => m.section),
      missing,
      truncated: matched.length > MAX_CHANGELOG_SECTIONS,
    },
  };
}

interface Heading {
  /** Index of the heading's (first) line. */
  readonly index: number;
  readonly level: number;
  readonly text: string;
  readonly version: SemVer | null;
  readonly date: string | null;
}

/** Marks code, heading and underline lines, and reads every heading outside code. */
function scanLines(lines: readonly string[]): { kinds: Uint8Array; headings: Heading[] } {
  const kinds = new Uint8Array(lines.length);
  const headings: Heading[] = [];
  let fence: { char: string; length: number } | null = null;
  let comment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence || comment) {
      kinds[i] = CODE;
      if (fence && closesFence(line, fence)) fence = null;
      if (comment && line.includes('-->')) comment = false;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    // A backtick fence's info string cannot contain a backtick (CommonMark), so inline code stays text.
    if (open && !(open[1]![0] === '`' && line.slice(open[0].length).includes('`'))) {
      kinds[i] = CODE;
      fence = { char: open[1]![0]!, length: open[1]!.length };
      continue;
    }
    const commentOpen = COMMENT_OPEN.exec(line);
    if (commentOpen) {
      kinds[i] = CODE;
      comment = !line.slice(commentOpen[0].length).includes('-->');
      continue;
    }
    const atx = ATX_OPEN.exec(line);
    if (atx) {
      kinds[i] = HEADING;
      headings.push(makeHeading(i, atx[1]!.length, atxText(line.slice(atx[0].length))));
      continue;
    }
    const underline = i + 1 < lines.length ? SETEXT_UNDERLINE.exec(lines[i + 1]!) : null;
    if (underline && startsSetext(line, i === 0 ? undefined : lines[i - 1], kinds[i - 1])) {
      kinds[i] = HEADING;
      kinds[i + 1] = UNDERLINE;
      headings.push(makeHeading(i, underline[1] ? 1 : 2, line.trim()));
      i += 1;
    }
  }
  return { kinds, headings };
}

function closesFence(line: string, fence: { char: string; length: number }): boolean {
  const trimmed = line.trimEnd();
  const indent = trimmed.length - trimmed.trimStart().length;
  const run = trimmed.slice(indent);
  return indent <= 3 && run.length >= fence.length && [...run].every((c) => c === fence.char);
}

/** Heading text without the optional closing `#` run (written as a loop to stay linear). */
function atxText(rest: string): string {
  const text = rest.trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end -= 1;
  if (end === 0) return '';
  return end < text.length && (text[end - 1] === ' ' || text[end - 1] === '\t') ? text.slice(0, end).trim() : text;
}

/** A setext heading here needs a one-line paragraph: a blank line, a heading or code before it. */
function startsSetext(line: string, previous: string | undefined, previousKind: number | undefined): boolean {
  if (line.trim() === '' || NOT_PARAGRAPH.test(line) || ATX_OPEN.test(line) || THEMATIC_BREAK.test(line)) return false;
  return previous === undefined || previous.trim() === '' || previousKind !== TEXT;
}

function makeHeading(index: number, level: number, text: string): Heading {
  const parsed = readVersionHeading(text);
  return { index, level, text, version: parsed?.version ?? null, date: parsed?.date ?? null };
}

/** Reads a version heading's text, or returns null when the heading does not start with a version. */
function readVersionHeading(text: string): { version: SemVer; date: string | null } | null {
  const rest = text.replace(ANCHOR, '').replace(SMALL_OPEN, '');
  const m = VERSION_START.exec(rest);
  if (!m) return null;
  let pos = m[0].length;
  if (m[1] !== undefined) {
    if (rest[pos] !== ']') return null;
    pos += 1;
    // An inline link `[2.0.0](https://…)` or a reference link `[2.0.0][ref]`.
    const closer = rest[pos] === '(' ? ')' : rest[pos] === '[' ? ']' : undefined;
    if (closer !== undefined) {
      const close = rest.indexOf(closer, pos);
      if (close !== -1) pos = close + 1;
    }
  }
  const next = rest[pos];
  if (next !== undefined && !AFTER_VERSION.test(next)) return null;
  const parsed = parseVersion(m[2]!);
  if (!parsed.ok) return null;
  return { version: parsed.value, date: DATE.exec(rest.slice(pos))?.[1] ?? null };
}

/** A section ends at the next version heading, or at any heading of the same or a higher level. */
function sectionEnd(headings: readonly Heading[], h: number, lineCount: number): number {
  const level = headings[h]!.level;
  for (let k = h + 1; k < headings.length; k++) {
    const next = headings[k]!;
    if (next.version || next.level <= level) return next.index;
  }
  return lineCount;
}

/**
 * Joins a section's lines without blank lines at the ends, or an `<a name>` line left for the
 * next heading; the file's last section also drops trailing link definitions.
 */
function sectionBody(lines: readonly string[], start: number, end: number, last: boolean): string {
  let first = start;
  let stop = end;
  while (first < stop && lines[first]!.trim() === '') first += 1;
  while (stop > first && droppedAtEnd(lines[stop - 1]!, last)) stop -= 1;
  let body = '';
  for (let i = first; i < stop && body.length <= MAX_SECTION_LENGTH; i++) body += (i === first ? '' : '\n') + lines[i];
  return cut(body, MAX_SECTION_LENGTH);
}

function droppedAtEnd(line: string, last: boolean): boolean {
  return line.trim() === '' || ANCHOR_LINE.test(line) || (last && LINK_REFERENCE.test(line));
}

function isBreakingTitle(title: string): boolean {
  return (BREAKING_TITLE.test(title) && !NON_BREAKING_TITLE.test(title)) || MAJOR_CHANGES_TITLE.test(title.trim());
}

function hasBreakingMarker(text: string): boolean {
  return BREAKING_MARKERS.some((re) => re.test(text));
}

/** Collects the section's breaking items: list items and paragraphs, outside code. */
function findBreaking(
  lines: readonly string[],
  kinds: Uint8Array,
  headings: readonly Heading[],
  h: number,
  start: number,
  end: number,
): string[] {
  const items: string[] = [];
  let next = h + 1; // the next sub-heading inside the section
  let scope: number | null = null; // level of the breaking sub-heading in force
  let label = false; // a bold `**Breaking changes**` line is in force
  let block: string[] = [];
  let blockLength = 0;
  let blockBreaking = false;
  const flush = (): void => {
    const item = cut(block.join(' ').trim(), MAX_ITEM_LENGTH);
    if (item !== '' && items.length < MAX_BREAKING_ITEMS && (blockBreaking || hasBreakingMarker(item))) items.push(item);
    block = [];
    blockLength = 0;
  };
  const add = (text: string, starts: boolean): void => {
    if (starts || block.length === 0) blockBreaking = scope !== null || label;
    if (blockLength > MAX_ITEM_LENGTH) return;
    block.push(text);
    blockLength += text.length + 1;
  };
  for (let i = start; i < end; i++) {
    const line = lines[i]!;
    const kind = kinds[i];
    if (kind === CODE || kind === UNDERLINE) continue;
    if (kind === HEADING) {
      flush();
      while (next < headings.length && headings[next]!.index < i) next += 1;
      const sub = headings[next]!;
      if (scope !== null && sub.level <= scope) scope = null;
      if (scope === null && isBreakingTitle(sub.text)) scope = sub.level;
      label = false;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === '' || THEMATIC_BREAK.test(line)) {
      flush();
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      flush();
      add((item[1] ?? '').trim(), true);
      continue;
    }
    const bold = BOLD_LABEL.exec(trimmed);
    if (bold) {
      flush();
      label = isBreakingTitle(bold[2]!);
      continue;
    }
    add(trimmed, false);
  }
  flush();
  return items;
}

/** Cuts text to `max` UTF-16 units ending in `…`, without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}
