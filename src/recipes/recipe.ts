import { parseRange, type ParseResult } from '../version/semver.ts';

/** The log parsers whose diagnostics a symptom can name. */
export const SYMPTOM_TOOLS = ['tsc', 'jest', 'vitest', 'pytest', 'python'] as const;

/** One of {@link SYMPTOM_TOOLS}. */
export type SymptomTool = (typeof SYMPTOM_TOOLS)[number];

/**
 * A sign that a recipe applies: `pattern` is a literal piece of a diagnostic's message
 * (whitespace runs compare as one space; case counts). `code` and `tool`, when set, must
 * also equal the diagnostic's code (`TS2339`, `TypeError`, `toBe`) and tool.
 */
export interface RecipeSymptom {
  readonly pattern: string;
  readonly code?: string;
  readonly tool?: SymptomTool;
}

/**
 * How a recipe fixes the break: a codemod or patch file in the recipe library (`ref`, a
 * relative path), or written instructions for the agent step (`text`).
 */
export type RecipeFix =
  | { readonly kind: 'codemod' | 'patch'; readonly ref: string }
  | { readonly kind: 'instructions'; readonly text: string };

/** A known fix for a break that an upgrade of one npm package causes. */
export interface Recipe {
  /** Lower-case words joined by `-` or `.`, such as `next-14-to-15-async-request-apis`. */
  readonly id: string;
  readonly title: string;
  /** The npm package name, exactly as in `package.json`. */
  readonly package: string;
  /** npm range the version before the upgrade must be in, such as `>=14 <15`. */
  readonly from: string;
  /** npm range the version after the upgrade must be in. */
  readonly to: string;
  /** At least one; a recipe applies when any of them matches a diagnostic. */
  readonly symptoms: readonly RecipeSymptom[];
  readonly fix: RecipeFix;
  /** https links to PRs where the fix worked. */
  readonly evidence: readonly string[];
  /** https links to migration guides or release notes behind the fix. */
  readonly docs: readonly string[];
}

/** Longest recipe JSON text accepted by {@link parseRecipeJson}. */
export const MAX_RECIPE_LENGTH = 64 * 1024;
/** Most symptoms in one recipe. */
export const MAX_SYMPTOMS = 20;
/** Shortest symptom pattern, so a pattern can't match nearly every message. */
export const MIN_PATTERN_LENGTH = 8;
/** Longest symptom pattern. */
export const MAX_PATTERN_LENGTH = 500;
/** Longest instructions text. */
export const MAX_INSTRUCTIONS_LENGTH = 4000;
/** Most links in `evidence` or in `docs`. */
export const MAX_LINKS = 50;

const MAX_ID_LENGTH = 100;
const MAX_TITLE_LENGTH = 120;
const MAX_NAME_LENGTH = 214;
const MAX_REF_LENGTH = 200;
const MAX_URL_LENGTH = 500;
const ID_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
// Capitals are allowed for legacy npm names such as `JSONStream`; matching is exact.
const NAME_RE = /^(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;
// C0 controls except tab and line breaks, DEL, C1 controls and the bidi controls.
const HIDDEN_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** True when the text holds a control character other than tab and line breaks, or a bidi control. */
export function hasHiddenCharacters(text: string): boolean {
  return HIDDEN_RE.test(text);
}

const LINE_BREAK_RE = /[\n\r\u2028\u2029]/;
const CODE_RE = /^[A-Za-z][A-Za-z0-9_.]{0,99}$/;
const REF_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const RECIPE_KEYS = ['id', 'title', 'package', 'from', 'to', 'symptoms', 'fix', 'evidence', 'docs'];
const SYMPTOM_KEYS = ['pattern', 'code', 'tool'];
const FIX_KINDS = ['codemod', 'patch', 'instructions'];

/** Collapses whitespace runs to one space and trims, as symptom matching does. */
export function normalizeMessage(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const quote = (text: string): string => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text);

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.username === '' && url.password === '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Collects issues as `path: problem` lines while a recipe is read. */
class Issues {
  readonly list: string[] = [];
  add(path: string, problem: string): void {
    this.list.push(`${path}: ${problem}`);
  }
  unknownKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) this.add(path === '' ? quote(key) : `${path}.${quote(key)}`, 'unknown field');
    }
  }
  /** Reads a non-blank string of at most `max` characters without control or bidi characters. */
  text(value: unknown, path: string, max: number, re?: RegExp): string | undefined {
    if (typeof value !== 'string') return void this.add(path, 'must be a string');
    if (value.trim() === '' || value.length > max) return void this.add(path, `must be 1 to ${max} characters`);
    if (HIDDEN_RE.test(value)) return void this.add(path, 'must not contain control or bidi characters');
    if (re !== undefined && !re.test(value)) return void this.add(path, `invalid value ${quote(value)}`);
    return value;
  }
  /** Like {@link Issues.text}, and also without line breaks. */
  line(value: unknown, path: string, max: number): string | undefined {
    if (typeof value === 'string' && LINE_BREAK_RE.test(value)) return void this.add(path, 'must be one line');
    return this.text(value, path, max);
  }
  range(value: unknown, path: string): string | undefined {
    const text = this.text(value, path, 256);
    if (text === undefined) return undefined;
    const parsed = parseRange(text);
    if (!parsed.ok) return void this.add(path, parsed.error);
    return text;
  }
  links(value: unknown, path: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_LINKS) {
      this.add(path, `must be a list of up to ${MAX_LINKS} links`);
      return [];
    }
    const links: string[] = [];
    // Index loop, not forEach: holes in a sparse list must be reported, not skipped.
    for (let i = 0; i < value.length; i++) {
      const link: unknown = value[i];
      if (isHttpsUrl(link)) links.push(link);
      else this.add(`${path}[${i}]`, 'must be an https URL');
    }
    return links;
  }
}

function readSymptom(value: unknown, path: string, issues: Issues): RecipeSymptom | undefined {
  if (!isRecord(value)) return void issues.add(path, 'must be an object');
  issues.unknownKeys(value, SYMPTOM_KEYS, path);
  const pattern = issues.text(value.pattern, `${path}.pattern`, MAX_PATTERN_LENGTH);
  if (pattern !== undefined && normalizeMessage(pattern).length < MIN_PATTERN_LENGTH) {
    issues.add(`${path}.pattern`, `must hold at least ${MIN_PATTERN_LENGTH} characters besides spaces at the ends`);
  }
  const code = value.code === undefined ? undefined : issues.text(value.code, `${path}.code`, 100, CODE_RE);
  let tool: SymptomTool | undefined;
  if (value.tool !== undefined) {
    if ((SYMPTOM_TOOLS as readonly unknown[]).includes(value.tool)) tool = value.tool as SymptomTool;
    else issues.add(`${path}.tool`, `must be one of ${SYMPTOM_TOOLS.join(', ')}`);
  }
  if (pattern === undefined) return undefined;
  return { pattern, ...(code !== undefined && { code }), ...(tool !== undefined && { tool }) };
}

function readFix(value: unknown, issues: Issues): RecipeFix | undefined {
  if (!isRecord(value)) return void issues.add('fix', 'must be an object');
  const kind = value.kind;
  if (typeof kind !== 'string' || !FIX_KINDS.includes(kind)) return void issues.add('fix.kind', `must be one of ${FIX_KINDS.join(', ')}`);
  if (kind === 'instructions') {
    issues.unknownKeys(value, ['kind', 'text'], 'fix');
    const text = issues.text(value.text, 'fix.text', MAX_INSTRUCTIONS_LENGTH);
    return text === undefined ? undefined : { kind, text };
  }
  issues.unknownKeys(value, ['kind', 'ref'], 'fix');
  const ref = issues.text(value.ref, 'fix.ref', MAX_REF_LENGTH, REF_RE);
  if (ref !== undefined && ref.split('/').some((part) => part === '.' || part === '..')) {
    return void issues.add('fix.ref', 'must not contain . or .. segments');
  }
  return ref === undefined ? undefined : { kind: kind as 'codemod' | 'patch', ref };
}

function readSymptoms(value: unknown, issues: Issues): RecipeSymptom[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SYMPTOMS) {
    issues.add('symptoms', `must be a list of 1 to ${MAX_SYMPTOMS} symptoms`);
    return [];
  }
  // Array.from turns holes in a sparse list into undefined, which is then reported.
  return Array.from(value as unknown[]).flatMap((item, i) => readSymptom(item, `symptoms[${i}]`, issues) ?? []);
}

/**
 * Checks that a value (such as parsed recipe JSON) is a valid {@link Recipe}: known fields
 * only, a lower-case id, a one-line title, an npm package name, `from`/`to` ranges the semver
 * parser accepts, 1 to {@link MAX_SYMPTOMS} symptoms, a relative `fix.ref` without `.`/`..`
 * segments and https links. No text may hold control or bidi characters (tabs and line breaks
 * are allowed except in the title); holes in lists are reported. `evidence` and `docs` may be left out. On failure the error lists every
 * problem as `path: problem`, separated by `; `.
 */
export function validateRecipe(value: unknown): ParseResult<Recipe> {
  if (!isRecord(value)) return { ok: false, error: 'recipe must be an object' };
  const issues = new Issues();
  issues.unknownKeys(value, RECIPE_KEYS, '');
  const id = issues.text(value.id, 'id', MAX_ID_LENGTH, ID_RE);
  const title = issues.line(value.title, 'title', MAX_TITLE_LENGTH);
  const pkg = issues.text(value.package, 'package', MAX_NAME_LENGTH, NAME_RE);
  const from = issues.range(value.from, 'from');
  const to = issues.range(value.to, 'to');
  const symptoms = readSymptoms(value.symptoms, issues);
  const fix = readFix(value.fix, issues);
  const evidence = issues.links(value.evidence, 'evidence');
  const docs = issues.links(value.docs, 'docs');
  if (issues.list.length > 0 || !id || !title || !pkg || !from || !to || !fix) {
    return { ok: false, error: issues.list.join('; ') };
  }
  return { ok: true, value: { id, title, package: pkg, from, to, symptoms, fix, evidence, docs } };
}

/** Parses recipe JSON text (up to {@link MAX_RECIPE_LENGTH}) and validates it with {@link validateRecipe}. */
export function parseRecipeJson(text: string): ParseResult<Recipe> {
  if (typeof text !== 'string') return { ok: false, error: 'recipe text must be a string' };
  if (text.length > MAX_RECIPE_LENGTH) return { ok: false, error: `recipe longer than ${MAX_RECIPE_LENGTH} characters` };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${(error as Error).message}` };
  }
  return validateRecipe(value);
}
