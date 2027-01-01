import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { diffPackageJson } from '../bump/npm.ts';
import { parseJestLog } from '../logs/jest.ts';
import { parseTscLog } from '../logs/tsc.ts';
import { MAX_MATCH_DIAGNOSTICS, MAX_MATCHED_DIAGNOSTICS, matchedDiagnostics, matchRecipes, type RecipeBump, type RecipeDiagnostic, type RecipeMatch } from './match.ts';
import { parseRecipeJson, validateRecipe, type Recipe } from './recipe.ts';

const LIBRARY = new URL('../../recipes/', import.meta.url);
const library: Recipe[] = readdirSync(LIBRARY)
  .filter((name) => name.endsWith('.json'))
  .map((name) => {
    const result = parseRecipeJson(readFileSync(new URL(name, LIBRARY), 'utf8'));
    if (!result.ok) throw new Error(`${name}: ${result.error}`);
    return result.value;
  });

function fixture(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/recipes/${name}`, import.meta.url), 'utf8');
}

function tscDiagnostics(): RecipeDiagnostic[] {
  const log = parseTscLog(fixture('tsc-upgrade.txt'));
  if (!log.ok) throw new Error(log.error);
  return [...log.value.diagnostics];
}

function jestFailures(): RecipeDiagnostic[] {
  const log = parseJestLog(fixture('jest-upgrade.txt'));
  if (!log.ok) throw new Error(log.error);
  return [...log.value.failures];
}

function match(recipes: readonly Recipe[], bump: RecipeBump, diagnostics: readonly RecipeDiagnostic[]): RecipeMatch[] {
  const result = matchRecipes(recipes, bump, diagnostics);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const ids = (matches: readonly RecipeMatch[]): string[] => matches.map((m) => m.recipe.id);

function recipe(overrides: Record<string, unknown>): Recipe {
  const result = validateRecipe({
    id: 'r',
    title: 'test recipe',
    package: 'pkg',
    from: '>=1 <2',
    to: '>=2 <3',
    symptoms: [{ pattern: 'something went wrong' }],
    fix: { kind: 'patch', ref: 'patches/r.patch' },
    ...overrides,
  });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const diag = (message: string, code: string | null = 'TS2339', tool = 'tsc'): RecipeDiagnostic => ({ tool, code, message });

test('matches the Next.js recipe to tsc diagnostics from a real-looking CI log', () => {
  const matches = match(library, { name: 'next', from: '14.2.3', to: '15.0.1' }, tscDiagnostics());
  assert.deepEqual(ids(matches), ['next-14-to-15-async-request-apis']);
  assert.deepEqual(matches[0]!.symptoms, [
    { symptom: 0, diagnostics: [0] },
    { symptom: 1, diagnostics: [1] },
  ]);
  assert.deepEqual(matches[0]!.specificity, { symptoms: 2, conditions: 4, boundedRanges: 2, patternLength: 56 });
});

test('reads bump specs from a package.json diff', () => {
  const diff = diffPackageJson({ dependencies: { next: '^14.2.0' } }, { dependencies: { next: '^15.0.0' } });
  assert.ok(diff.ok);
  assert.deepEqual(ids(match(library, diff.value[0]!, tscDiagnostics())), ['next-14-to-15-async-request-apis']);
});

test('returns every applicable recipe for a package, most specific first', () => {
  const matches = match(library, { name: '@types/react', from: '18.3.3', to: '19.0.2' }, tscDiagnostics());
  // Same symptom count, conditions and ranges: the longer matched pattern ranks first.
  assert.deepEqual(ids(matches), ['types-react-18-to-19-useref-argument', 'types-react-18-to-19-global-jsx']);
  assert.deepEqual(matches[1]!.symptoms, [{ symptom: 0, diagnostics: [2] }]);
});

test('matches Jest failures by tool and code', () => {
  const failures = jestFailures();
  const jest = match(library, { name: 'jest', from: '29.7.0', to: '30.0.0' }, failures);
  assert.deepEqual(ids(jest), ['jest-29-to-30-removed-matcher-aliases']);
  assert.deepEqual(jest[0]!.symptoms, [{ symptom: 0, diagnostics: [0] }]);
  const uuid = match(library, { name: 'uuid', from: '3.4.0', to: '9.0.1' }, failures);
  assert.deepEqual(uuid[0]!.symptoms, [{ symptom: 1, diagnostics: [1] }]);
});

test('does not match another package, or versions outside the ranges', () => {
  const diagnostics = tscDiagnostics();
  assert.deepEqual(match(library, { name: 'next-auth', from: '14.0.0', to: '15.0.0' }, diagnostics), []);
  assert.deepEqual(match(library, { name: 'next', from: '13.5.6', to: '15.0.1' }, diagnostics), []);
  assert.deepEqual(match(library, { name: 'next', from: '14.2.3', to: '16.0.0' }, diagnostics), []);
  // npm semantics: a release candidate is not in `>=15 <16`.
  assert.deepEqual(match(library, { name: 'next', from: '14.2.3', to: '15.0.0-rc.1' }, diagnostics), []);
});

test('does not match when no symptom fits a diagnostic', () => {
  const unrelated = [diag("Type 'string' is not assignable to type 'number'.", 'TS2322')];
  assert.deepEqual(match(library, { name: 'next', from: '14.2.3', to: '15.0.1' }, unrelated), []);
  assert.deepEqual(match(library, { name: 'next', from: '14.2.3', to: '15.0.1' }, []), []);
});

test('a symptom code or tool must equal the diagnostic one', () => {
  const r = recipe({ symptoms: [{ pattern: 'something went wrong', code: 'TS2339', tool: 'tsc' }] });
  const bump = { name: 'pkg', from: '1.0.0', to: '2.0.0' };
  assert.equal(match([r], bump, [diag('something went wrong')]).length, 1);
  assert.equal(match([r], bump, [diag('something went wrong', 'TS2322')]).length, 0);
  assert.equal(match([r], bump, [diag('something went wrong', null)]).length, 0);
  assert.equal(match([r], bump, [diag('something went wrong', 'TS2339', 'vitest')]).length, 0);
});

test('compares patterns with whitespace collapsed, but case-sensitively', () => {
  const r = recipe({ symptoms: [{ pattern: "Type 'A'\n  is not assignable" }] });
  const bump = { name: 'pkg', from: '1.0.0', to: '2.0.0' };
  assert.equal(match([r], bump, [diag("Type 'A' is not\n    assignable to type 'B'.")]).length, 1);
  assert.equal(match([r], bump, [diag("type 'a' is not assignable to type 'B'.")]).length, 0);
});

test('ranks by symptoms, then conditions, then bounded ranges, then pattern length, then id', () => {
  const bump = { name: 'pkg', from: '1.5.0', to: '2.1.0' };
  const diagnostics = [diag('first problem appears here'), diag('second problem appears here')];
  const two = recipe({ id: 'two-symptoms', symptoms: [{ pattern: 'first problem' }, { pattern: 'second problem' }] });
  const coded = recipe({ id: 'coded', symptoms: [{ pattern: 'first problem', code: 'TS2339' }] });
  const bounded = recipe({ id: 'bounded', symptoms: [{ pattern: 'first problem' }] });
  const open = recipe({ id: 'open', to: '>=2', symptoms: [{ pattern: 'first problem appears' }] });
  const longer = recipe({ id: 'longer', to: '>=2', symptoms: [{ pattern: 'first problem appears here' }] });
  const twin = recipe({ id: 'a-twin', to: '>=2', symptoms: [{ pattern: 'first problem appears here' }] });
  const ranked = match([open, twin, longer, bounded, coded, two], bump, diagnostics);
  assert.deepEqual(ids(ranked), ['two-symptoms', 'coded', 'bounded', 'a-twin', 'longer', 'open']);
});

test('keeps at most MAX_MATCHED_DIAGNOSTICS indexes per symptom', () => {
  const r = recipe({});
  const many = Array.from({ length: MAX_MATCHED_DIAGNOSTICS + 5 }, () => diag('something went wrong'));
  const [only] = match([r], { name: 'pkg', from: '1.0.0', to: '2.0.0' }, many);
  assert.equal(only!.symptoms[0]!.diagnostics.length, MAX_MATCHED_DIAGNOSTICS);
});

test('matchedDiagnostics lists every diagnostic a matched symptom fits, past the evidence cap', () => {
  const r = recipe({ symptoms: [{ pattern: 'something went wrong', code: 'TS2339' }, { pattern: 'another failure here' }, { pattern: 'never appears anywhere' }] });
  const diagnostics = [
    ...Array.from({ length: MAX_MATCHED_DIAGNOSTICS + 5 }, () => diag('something   went wrong')),
    diag('something went wrong', 'TS9999'), // the code condition fails
    diag('unrelated message text'),
    diag('another failure here', null, 'jest'),
  ];
  const [only] = match([r], { name: 'pkg', from: '1.0.0', to: '2.0.0' }, diagnostics);
  const expected = [...Array.from({ length: MAX_MATCHED_DIAGNOSTICS + 5 }, (_, i) => i), MAX_MATCHED_DIAGNOSTICS + 7];
  assert.deepEqual(matchedDiagnostics(only!, diagnostics), expected);
  assert.deepEqual(matchedDiagnostics(only!, []), []);
});

test('fails when a bump version cannot be read or there are too many diagnostics', () => {
  assert.deepEqual(matchRecipes(library, { name: 'next', from: null, to: '15.0.0' }, []), {
    ok: false,
    error: 'bump has no "from" version',
  });
  assert.deepEqual(matchRecipes(library, { name: 'next', from: '14.0.0', to: 'latest' }, []), {
    ok: false,
    error: 'cannot read a version from bump "to" "latest"',
  });
  const many = Array(MAX_MATCH_DIAGNOSTICS + 1).fill(diag('x'));
  assert.deepEqual(matchRecipes(library, { name: 'next', from: '14.0.0', to: '15.0.0' }, many), {
    ok: false,
    error: 'more than 3000 diagnostics',
  });
});

test('throws for a recipe that skipped validation', () => {
  const broken = { ...recipe({}), from: '1 - 2' };
  assert.throws(() => matchRecipes([broken], { name: 'pkg', from: '1.0.0', to: '2.0.0' }, []), TypeError);
});
