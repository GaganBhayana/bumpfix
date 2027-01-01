import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CODEMOD_EDITS, MAX_CODEMOD_LENGTH, MAX_EDIT_TEXT_LENGTH, parseCodemodJson, validateCodemod } from './codemod.ts';

const edit = { find: "from 'dep/v4'", replace: "from 'dep'" };
const failure = (value: unknown): string => {
  const result = validateCodemod(value);
  assert.equal(result.ok, false, JSON.stringify(value));
  return result.ok ? '' : result.error;
};

test('reads literal edits; replace may be empty and hold tabs and line breaks', () => {
  assert.deepEqual(validateCodemod({ edits: [edit, { find: '\ttoBeCalled(\n', replace: '' }] }), {
    ok: true,
    value: { edits: [edit, { find: '\ttoBeCalled(\n', replace: '' }] },
  });
  assert.deepEqual(parseCodemodJson(JSON.stringify({ edits: [edit] })), { ok: true, value: { edits: [edit] } });
});

test('refuses unknown fields, code, and edits of the wrong shape, listing every problem', () => {
  assert.equal(failure(null), 'codemod must be an object');
  assert.equal(failure([edit]), 'codemod must be an object');
  assert.equal(failure({ edits: [edit], script: 'rm -rf /' }), '"script": unknown field');
  assert.equal(failure({ edits: [] }), `edits: must be a list of 1 to ${MAX_CODEMOD_EDITS} edits`);
  assert.equal(failure({ edits: Array(MAX_CODEMOD_EDITS + 1).fill(edit) }), `edits: must be a list of 1 to ${MAX_CODEMOD_EDITS} edits`);
  assert.equal(failure({ edits: 'x' }), `edits: must be a list of 1 to ${MAX_CODEMOD_EDITS} edits`);
  assert.equal(failure({ edits: [edit, , edit] }), 'edits[1]: must be an object');
  assert.equal(failure({ edits: [{ ...edit, regex: true }] }), 'edits[0]."regex": unknown field');
  assert.equal(
    failure({ edits: [{ find: '  short  ', replace: 1 }] }),
    `edits[0].find: must be a string of 8 to ${MAX_EDIT_TEXT_LENGTH} characters, not counting spaces at the ends; edits[0].replace: must be a string of up to ${MAX_EDIT_TEXT_LENGTH} characters`,
  );
  assert.match(failure({ edits: [{ find: 'x'.repeat(MAX_EDIT_TEXT_LENGTH + 1), replace: '' }] }), /^edits\[0\]\.find: /);
  assert.match(failure({ edits: [{ find: 'abcdefgh', replace: 'y'.repeat(MAX_EDIT_TEXT_LENGTH + 1) }] }), /^edits\[0\]\.replace: /);
  assert.equal(failure({ edits: [{ find: 'abcdefgh', replace: 'abcdefgh' }] }), 'edits[0]: replace must differ from find');
  assert.equal(failure({ edits: [{ find: 'abc\u202edefgh', replace: '' }] }), 'edits[0].find: must not contain control or bidi characters');
  assert.equal(failure({ edits: [{ find: 'abcdefgh', replace: 'x\u0000' }] }), 'edits[0].replace: must not contain control or bidi characters');
});

test('parseCodemodJson refuses long text and invalid JSON', () => {
  assert.deepEqual(parseCodemodJson(' '.repeat(MAX_CODEMOD_LENGTH + 1)), { ok: false, error: `codemod longer than ${MAX_CODEMOD_LENGTH} characters` });
  const bad = parseCodemodJson('{ edits: ');
  assert.ok(!bad.ok);
  assert.match(bad.error, /^invalid JSON: /);
  assert.deepEqual(parseCodemodJson(42 as unknown as string), { ok: false, error: 'codemod text must be a string' });
});
