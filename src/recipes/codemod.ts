import type { ParseResult } from '../version/semver.ts';
import { hasHiddenCharacters } from './recipe.ts';

/**
 * One literal edit: `find` is the anchor, text that must occur exactly once in the file, and
 * it is replaced by `replace`. Neither is a pattern, so a recipe cannot make matching slow,
 * and `replace` is inserted as written (no `$&` or other substitutions).
 */
export interface CodemodEdit {
  readonly find: string;
  readonly replace: string;
}

/**
 * What a `codemod` recipe's `ref` points to: a JSON file of literal, anchored edits. It holds
 * data only, never code, so a contributed recipe cannot run anything. The ladder applies the
 * edits in order to each file named by a diagnostic the recipe's symptoms matched.
 */
export interface CodemodSpec {
  readonly edits: readonly CodemodEdit[];
}

/** Longest codemod JSON text accepted by {@link parseCodemodJson}. */
export const MAX_CODEMOD_LENGTH = 64 * 1024;
/** Most edits in one codemod. */
export const MAX_CODEMOD_EDITS = 20;
/** Shortest anchor, so an anchor is specific enough to occur once. */
export const MIN_ANCHOR_LENGTH = 8;
/** Longest `find` or `replace` text. */
export const MAX_EDIT_TEXT_LENGTH = 2000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readEdit(value: unknown, path: string, issues: string[]): CodemodEdit | undefined {
  if (!isRecord(value)) return void issues.push(`${path}: must be an object`);
  for (const key of Object.keys(value)) {
    if (key !== 'find' && key !== 'replace') issues.push(`${path}.${JSON.stringify(key.slice(0, 80))}: unknown field`);
  }
  const { find, replace } = value;
  const before = issues.length;
  if (typeof find !== 'string' || find.trim().length < MIN_ANCHOR_LENGTH || find.length > MAX_EDIT_TEXT_LENGTH) {
    issues.push(`${path}.find: must be a string of ${MIN_ANCHOR_LENGTH} to ${MAX_EDIT_TEXT_LENGTH} characters, not counting spaces at the ends`);
  } else if (hasHiddenCharacters(find)) issues.push(`${path}.find: must not contain control or bidi characters`);
  if (typeof replace !== 'string' || replace.length > MAX_EDIT_TEXT_LENGTH) {
    issues.push(`${path}.replace: must be a string of up to ${MAX_EDIT_TEXT_LENGTH} characters`);
  } else if (hasHiddenCharacters(replace)) issues.push(`${path}.replace: must not contain control or bidi characters`);
  if (issues.length > before) return undefined;
  if (find === replace) return void issues.push(`${path}: replace must differ from find`);
  return { find: find as string, replace: replace as string };
}

/**
 * Checks that a value (such as parsed codemod JSON) is a valid {@link CodemodSpec}: an object
 * with only `edits`, a list of 1 to {@link MAX_CODEMOD_EDITS} edits, each with only `find`
 * (at least {@link MIN_ANCHOR_LENGTH} characters besides spaces at the ends) and `replace`
 * (may be empty), both at most {@link MAX_EDIT_TEXT_LENGTH} characters, without control or
 * bidi characters (tabs and line breaks are allowed), and different. On failure the error
 * lists every problem as `path: problem`, separated by `; `.
 */
export function validateCodemod(value: unknown): ParseResult<CodemodSpec> {
  if (!isRecord(value)) return { ok: false, error: 'codemod must be an object' };
  const issues: string[] = [];
  for (const key of Object.keys(value)) {
    if (key !== 'edits') issues.push(`${JSON.stringify(key.slice(0, 80))}: unknown field`);
  }
  const list = value.edits;
  const edits: CodemodEdit[] = [];
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CODEMOD_EDITS) {
    issues.push(`edits: must be a list of 1 to ${MAX_CODEMOD_EDITS} edits`);
  } else {
    // Index loop: holes in a sparse list are read as undefined and reported.
    for (let i = 0; i < list.length; i++) {
      const edit = readEdit(list[i], `edits[${i}]`, issues);
      if (edit !== undefined) edits.push(edit);
    }
  }
  return issues.length > 0 ? { ok: false, error: issues.join('; ') } : { ok: true, value: { edits } };
}

/** Parses codemod JSON text (up to {@link MAX_CODEMOD_LENGTH}) and validates it with {@link validateCodemod}. */
export function parseCodemodJson(text: string): ParseResult<CodemodSpec> {
  if (typeof text !== 'string') return { ok: false, error: 'codemod text must be a string' };
  if (text.length > MAX_CODEMOD_LENGTH) return { ok: false, error: `codemod longer than ${MAX_CODEMOD_LENGTH} characters` };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${(error as Error).message}` };
  }
  return validateCodemod(value);
}
