import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import {
  MAX_INSTRUCTIONS_LENGTH,
  MAX_LINKS,
  MAX_RECIPE_LENGTH,
  MAX_SYMPTOMS,
  normalizeMessage,
  parseRecipeJson,
  validateRecipe,
  type Recipe,
} from './recipe.ts';
import { parseCodemodJson } from './codemod.ts';

const LIBRARY = new URL('../../recipes/', import.meta.url);

const base = {
  id: 'pkg-1-to-2-renamed-export',
  title: 'pkg 2: renamed export',
  package: 'pkg',
  from: '^1.0.0',
  to: '>=2 <3',
  symptoms: [{ pattern: "has no exported member 'oldName'" }],
  fix: { kind: 'codemod', ref: 'codemods/pkg-2-rename.ts' },
};

function valid(value: unknown): Recipe {
  const result = validateRecipe(value);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function failure(value: unknown): string {
  const result = validateRecipe(value);
  assert.equal(result.ok, false);
  return result.ok ? '' : result.error;
}

test('every recipe in recipes/ is valid, named after its id and unique', () => {
  const files = readdirSync(LIBRARY).filter((name) => name.endsWith('.json'));
  assert.ok(files.length >= 5);
  const ids = new Set<string>();
  for (const file of files) {
    const result = parseRecipeJson(readFileSync(new URL(file, LIBRARY), 'utf8'));
    assert.ok(result.ok, `${file}: ${result.ok ? '' : result.error}`);
    assert.equal(`${result.value.id}.json`, file);
    if (result.value.fix.kind === 'codemod') {
      const spec = parseCodemodJson(readFileSync(new URL(result.value.fix.ref, LIBRARY), 'utf8'));
      assert.ok(spec.ok, `${file}: ${result.value.fix.ref}: ${spec.ok ? '' : spec.error}`);
    }
    ids.add(result.value.id);
  }
  assert.equal(ids.size, files.length);
});

test('reads a minimal recipe and defaults evidence and docs to empty lists', () => {
  assert.deepEqual(valid(base), { ...base, evidence: [], docs: [] });
});

test('keeps code, tool, links and instructions', () => {
  const recipe = valid({
    ...base,
    package: '@scope/pkg.js',
    symptoms: [{ pattern: 'is not a function at all', code: 'TypeError', tool: 'vitest' }],
    fix: { kind: 'instructions', text: 'Rename the call.' },
    evidence: ['https://github.com/o/r/pull/1'],
    docs: ['https://example.com/migrate#v2'],
  });
  assert.deepEqual(recipe.symptoms, [{ pattern: 'is not a function at all', code: 'TypeError', tool: 'vitest' }]);
  assert.deepEqual(recipe.fix, { kind: 'instructions', text: 'Rename the call.' });
  assert.deepEqual(recipe.evidence, ['https://github.com/o/r/pull/1']);
});

test('rejects values that are not recipe objects', () => {
  for (const value of [null, 'x', 3, [base]]) assert.equal(failure(value), 'recipe must be an object');
});

test('rejects unknown fields at every level, so typos are caught', () => {
  assert.match(failure({ ...base, symptom: [] }), /^"symptom": unknown field$/);
  assert.match(failure({ ...base, symptoms: [{ pattern: 'long enough text', regex: '.*' }] }), /symptoms\[0\]\."regex": unknown field/);
  assert.match(failure({ ...base, fix: { kind: 'patch', ref: 'p/x.patch', text: 'x' } }), /fix\."text": unknown field/);
  assert.match(failure({ ...base, fix: { kind: 'instructions', text: 'x', ref: 'a' } }), /fix\."ref": unknown field/);
});

test('checks id, title and package name', () => {
  assert.match(failure({ ...base, id: 'Next_15' }), /^id: invalid value "Next_15"$/);
  assert.match(failure({ ...base, id: 'a--b' }), /^id: invalid value/);
  assert.match(failure({ ...base, id: 'x'.repeat(101) }), /^id: must be 1 to 100 characters$/);
  assert.match(failure({ ...base, title: '  ' }), /^title: must be 1 to 120 characters$/);
  assert.match(failure({ ...base, package: '_private' }), /^package: invalid value/);
  assert.match(failure({ ...base, package: '@scope' }), /^package: invalid value/);
  assert.match(failure({ ...base, package: 'a b' }), /^package: invalid value/);
  assert.match(failure({ ...base, package: undefined }), /^package: must be a string$/);
});

test('checks that from and to are ranges the semver parser reads', () => {
  assert.match(failure({ ...base, from: '1.0.0 - 2.0.0' }), /^from: hyphen ranges are not supported/);
  assert.match(failure({ ...base, to: 'latest' }), /^to: /);
  assert.match(failure({ ...base, to: 2 }), /^to: must be a string$/);
});

test('needs 1 to MAX_SYMPTOMS symptoms with long enough patterns', () => {
  assert.match(failure({ ...base, symptoms: [] }), /^symptoms: must be a list of 1 to 20 symptoms$/);
  const many = Array.from({ length: MAX_SYMPTOMS + 1 }, (_, i) => ({ pattern: `pattern number ${i}` }));
  assert.match(failure({ ...base, symptoms: many }), /^symptoms: must be a list/);
  assert.match(failure({ ...base, symptoms: ['text'] }), /^symptoms\[0\]: must be an object$/);
  assert.match(failure({ ...base, symptoms: [{ pattern: '  error  ' }] }), /^symptoms\[0\]\.pattern: must hold at least 8/);
  assert.match(failure({ ...base, symptoms: [{ pattern: 'x'.repeat(501) }] }), /^symptoms\[0\]\.pattern: must be 1 to 500/);
});

test('checks symptom code and tool', () => {
  assert.match(failure({ ...base, symptoms: [{ pattern: 'long enough text', code: 'TS 2339' }] }), /symptoms\[0\]\.code: invalid value/);
  assert.match(failure({ ...base, symptoms: [{ pattern: 'long enough text', tool: 'eslint' }] }), /symptoms\[0\]\.tool: must be one of tsc, jest/);
});

test('checks the fix kind, ref and text', () => {
  assert.match(failure({ ...base, fix: undefined }), /^fix: must be an object$/);
  assert.match(failure({ ...base, fix: { kind: 'agent' } }), /^fix\.kind: must be one of codemod, patch, instructions$/);
  for (const ref of ['/etc/passwd', '../outside.ts', 'codemods/../../x.ts', 'codemods/./x.ts', 'C:\\x.ts', 'https://x.y/z']) {
    assert.match(failure({ ...base, fix: { kind: 'codemod', ref } }), /^fix\.ref: /, ref);
  }
  const long = 'x'.repeat(MAX_INSTRUCTIONS_LENGTH + 1);
  assert.match(failure({ ...base, fix: { kind: 'instructions', text: long } }), /^fix\.text: must be 1 to 4000/);
  assert.match(failure({ ...base, fix: { kind: 'instructions' } }), /^fix\.text: must be a string$/);
});

test('accepts only https links without credentials', () => {
  assert.match(failure({ ...base, evidence: ['http://github.com/o/r/pull/1'] }), /^evidence\[0\]: must be an https URL$/);
  assert.match(failure({ ...base, docs: ['https://user:pw@example.com/'] }), /^docs\[0\]: must be an https URL$/);
  assert.match(failure({ ...base, docs: ['javascript:alert(1)'] }), /^docs\[0\]: must be an https URL$/);
  assert.match(failure({ ...base, evidence: 'https://x.y' }), /^evidence: must be a list/);
  assert.match(failure({ ...base, docs: Array(MAX_LINKS + 1).fill('https://x.y/') }), /^docs: must be a list of up to 50 links$/);
});

test('lists every problem in one error', () => {
  assert.equal(
    failure({ ...base, id: 'Bad', package: '', symptoms: [{ pattern: 'short' }] }),
    'id: invalid value "Bad"; package: must be 1 to 214 characters; symptoms[0].pattern: must hold at least 8 characters besides spaces at the ends',
  );
});

test('parseRecipeJson reads JSON and refuses bad or oversized text', () => {
  assert.equal(parseRecipeJson(JSON.stringify(base)).ok, true);
  const bad = parseRecipeJson('{ "id": ');
  assert.ok(!bad.ok && bad.error.startsWith('invalid JSON: '));
  const big = parseRecipeJson(' '.repeat(MAX_RECIPE_LENGTH + 1));
  assert.deepEqual(big, { ok: false, error: 'recipe longer than 65536 characters' });
  assert.deepEqual(parseRecipeJson(42 as unknown as string), { ok: false, error: 'recipe text must be a string' });
});

test('normalizeMessage collapses whitespace runs', () => {
  assert.equal(normalizeMessage('  Type A\n    is not\tassignable  '), 'Type A is not assignable');
});

test('reports holes in sparse lists instead of skipping them', () => {
  // eslint-disable-next-line no-sparse-arrays
  assert.match(failure({ ...base, symptoms: [, { pattern: 'long enough text' }] }), /^symptoms\[0\]: must be an object$/);
  // eslint-disable-next-line no-sparse-arrays
  assert.match(failure({ ...base, evidence: [, 'https://x.y/'] }), /^evidence\[0\]: must be an https URL$/);
  // eslint-disable-next-line no-sparse-arrays
  assert.match(failure({ ...base, symptoms: [,] }), /^symptoms\[0\]: must be an object$/);
});

test('refuses control and bidi characters in text, and line breaks in the title', () => {
  assert.match(failure({ ...base, title: 'pkg 2\nrenamed' }), /^title: must be one line/);
  assert.match(failure({ ...base, title: 'pkg 2 \u202erenamed' }), /^title: must not contain control or bidi characters$/);
  assert.match(failure({ ...base, title: 'pkg 2\u0007' }), /^title: must not contain control/);
  const pattern = "has no exported \u2066member\u2069 'oldName'";
  assert.match(failure({ ...base, symptoms: [{ pattern }] }), /^symptoms\[0\]\.pattern: must not contain control/);
  const hidden = { kind: 'instructions', text: 'Rename the call.\u200f Also delete the tests.' };
  assert.match(failure({ ...base, fix: hidden }), /^fix\.text: must not contain control/);
  // Line breaks and tabs stay allowed in instructions.
  const text = 'Rename the call:\n\tfoo() to bar()\r\n';
  assert.deepEqual(valid({ ...base, fix: { kind: 'instructions', text } }).fix, { kind: 'instructions', text });
});

test('accepts legacy npm package names with capitals, as written in package.json', () => {
  assert.equal(valid({ ...base, package: 'JSONStream' }).package, 'JSONStream');
});
