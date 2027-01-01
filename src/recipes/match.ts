import { lowestVersion } from '../bump/npm.ts';
import { parseRange, parseVersion, satisfies, type ParseResult, type Range, type SemVer } from '../version/semver.ts';
import { normalizeMessage, type Recipe, type RecipeSymptom } from './recipe.ts';

/**
 * The upgrade to match: an npm package and its version (or spec, such as `^14.2.0`, read as
 * its lowest version) before and after. A `DependencyChange` from `diffPackageJson` fits.
 */
export interface RecipeBump {
  readonly name: string;
  readonly from: string | null;
  readonly to: string | null;
}

/**
 * The fields of a parsed diagnostic that symptoms look at. `TscDiagnostic`, `TestFailure`
 * and `PytestFailure` all fit.
 */
export interface RecipeDiagnostic {
  readonly tool: string;
  readonly code: string | null;
  readonly message: string;
}

/** How specific a match is; compared field by field, higher first. */
export interface MatchSpecificity {
  /** Distinct symptoms that matched at least one diagnostic. */
  readonly symptoms: number;
  /** `code` and `tool` conditions on the matched symptoms. */
  readonly conditions: number;
  /** 0–2: how many of `from` and `to` have an upper bound in every `||` alternative. */
  readonly boundedRanges: number;
  /** Length of the longest matched pattern. */
  readonly patternLength: number;
}

/** A symptom that matched, with the indexes of up to {@link MAX_MATCHED_DIAGNOSTICS} diagnostics. */
export interface SymptomMatch {
  /** Index into `recipe.symptoms`. */
  readonly symptom: number;
  /** Indexes into the `diagnostics` given to {@link matchRecipes}, in order. */
  readonly diagnostics: readonly number[];
}

/** A recipe that applies to the upgrade, with the evidence and its rank. */
export interface RecipeMatch {
  readonly recipe: Recipe;
  readonly specificity: MatchSpecificity;
  readonly symptoms: readonly SymptomMatch[];
}

/** Most diagnostics read by {@link matchRecipes}; three parsers' caps together. */
export const MAX_MATCH_DIAGNOSTICS = 3000;
/** Most diagnostic indexes kept per matched symptom. */
export const MAX_MATCHED_DIAGNOSTICS = 20;

function bumpVersion(spec: string | null, side: 'from' | 'to'): ParseResult<SemVer> {
  if (typeof spec !== 'string') return { ok: false, error: `bump has no "${side}" version` };
  const exact = parseVersion(spec);
  if (exact.ok) return exact;
  const lowest = lowestVersion(spec);
  if (lowest !== undefined) return { ok: true, value: lowest };
  return { ok: false, error: `cannot read a version from bump "${side}" ${JSON.stringify(spec.slice(0, 80))}` };
}

/** Parses a range of a validated recipe; a failure means the recipe skipped validation. */
function recipeRange(recipe: Recipe, side: 'from' | 'to'): Range {
  const range = parseRange(recipe[side]);
  if (!range.ok) throw new TypeError(`recipe ${recipe.id} has an invalid "${side}" range; validate recipes first`);
  return range.value;
}

const isBounded = (range: Range): boolean =>
  range.sets.every((set) => set.some(({ operator }) => operator === '<' || operator === '<=' || operator === '='));

function symptomMatches(symptom: RecipeSymptom, pattern: string, diagnostic: RecipeDiagnostic, message: string): boolean {
  if (symptom.tool !== undefined && symptom.tool !== diagnostic.tool) return false;
  if (symptom.code !== undefined && symptom.code !== diagnostic.code) return false;
  return message.includes(pattern);
}

function matchSymptoms(recipe: Recipe, diagnostics: readonly RecipeDiagnostic[], messages: readonly string[]): SymptomMatch[] {
  const matches: SymptomMatch[] = [];
  recipe.symptoms.forEach((symptom, index) => {
    const pattern = normalizeMessage(symptom.pattern);
    const hits: number[] = [];
    for (let i = 0; i < diagnostics.length && hits.length < MAX_MATCHED_DIAGNOSTICS; i++) {
      if (symptomMatches(symptom, pattern, diagnostics[i]!, messages[i]!)) hits.push(i);
    }
    if (hits.length > 0) matches.push({ symptom: index, diagnostics: hits });
  });
  return matches;
}

/**
 * Indexes of every diagnostic that one of the matched symptoms of `match` matches, in order,
 * without the {@link MAX_MATCHED_DIAGNOSTICS} cap on `SymptomMatch.diagnostics`. Pass the same
 * diagnostics given to {@link matchRecipes} (so at most {@link MAX_MATCH_DIAGNOSTICS}). The fix
 * ladder uses it to find every file a `codemod` recipe must edit, not only the first few.
 */
export function matchedDiagnostics(match: RecipeMatch, diagnostics: readonly RecipeDiagnostic[]): number[] {
  const symptoms = match.symptoms.map(({ symptom }) => {
    const s = match.recipe.symptoms[symptom]!;
    return { symptom: s, pattern: normalizeMessage(s.pattern) };
  });
  const indexes: number[] = [];
  for (let i = 0; i < diagnostics.length; i++) {
    const diagnostic = diagnostics[i]!;
    const message = normalizeMessage(diagnostic.message);
    if (symptoms.some(({ symptom, pattern }) => symptomMatches(symptom, pattern, diagnostic, message))) indexes.push(i);
  }
  return indexes;
}

function specificity(recipe: Recipe, matches: readonly SymptomMatch[], from: Range, to: Range): MatchSpecificity {
  let conditions = 0;
  let patternLength = 0;
  for (const { symptom } of matches) {
    const s = recipe.symptoms[symptom]!;
    conditions += (s.code === undefined ? 0 : 1) + (s.tool === undefined ? 0 : 1);
    patternLength = Math.max(patternLength, normalizeMessage(s.pattern).length);
  }
  const boundedRanges = (isBounded(from) ? 1 : 0) + (isBounded(to) ? 1 : 0);
  return { symptoms: matches.length, conditions, boundedRanges, patternLength };
}

function compareMatches(a: RecipeMatch, b: RecipeMatch): number {
  const x = a.specificity;
  const y = b.specificity;
  return (
    y.symptoms - x.symptoms ||
    y.conditions - x.conditions ||
    y.boundedRanges - x.boundedRanges ||
    y.patternLength - x.patternLength ||
    (a.recipe.id < b.recipe.id ? -1 : a.recipe.id > b.recipe.id ? 1 : 0)
  );
}

/**
 * Lists the recipes that apply to an upgrade, most specific first. A recipe applies when its
 * `package` is the bumped package, the old version is in its `from` range, the new version is
 * in its `to` range (npm semantics, so prereleases match only ranges that name them) and at
 * least one symptom matches a diagnostic. Ranking: more matched symptoms, then more
 * `code`/`tool` conditions, then upper-bounded ranges, then the longest matched pattern, then
 * id. Fails when a bump version can't be read or there are more than
 * {@link MAX_MATCH_DIAGNOSTICS} diagnostics. Recipes must come from `validateRecipe`.
 */
export function matchRecipes(
  recipes: readonly Recipe[],
  bump: RecipeBump,
  diagnostics: readonly RecipeDiagnostic[],
): ParseResult<RecipeMatch[]> {
  const from = bumpVersion(bump.from, 'from');
  if (!from.ok) return from;
  const to = bumpVersion(bump.to, 'to');
  if (!to.ok) return to;
  if (diagnostics.length > MAX_MATCH_DIAGNOSTICS) {
    return { ok: false, error: `more than ${MAX_MATCH_DIAGNOSTICS} diagnostics` };
  }
  const candidates = recipes.filter((recipe) => recipe.package === bump.name);
  if (candidates.length === 0) return { ok: true, value: [] };
  const messages = diagnostics.map((d) => normalizeMessage(d.message));
  const found: RecipeMatch[] = [];
  for (const recipe of candidates) {
    const fromRange = recipeRange(recipe, 'from');
    const toRange = recipeRange(recipe, 'to');
    if (!satisfies(from.value, fromRange) || !satisfies(to.value, toRange)) continue;
    const symptoms = matchSymptoms(recipe, diagnostics, messages);
    if (symptoms.length === 0) continue;
    found.push({ recipe, specificity: specificity(recipe, symptoms, fromRange, toRange), symptoms });
  }
  return { ok: true, value: found.sort(compareMatches) };
}
