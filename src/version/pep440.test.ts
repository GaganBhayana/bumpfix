import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_INPUT_LENGTH, type BumpKind } from './semver.ts';
import { classifyPep440Bump, comparePep440, parsePep440, type Pep440Version } from './pep440.ts';

function v(text: string): Pep440Version {
  const result = parsePep440(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

test('parses PEP 440 versions and normalises their spellings', () => {
  const cases: [text: string, expected: Pep440Version][] = [
    ['2.0', { epoch: 0, release: [2, 0] }],
    ['1.2.3.4', { epoch: 0, release: [1, 2, 3, 4] }],
    ['v1.0', { epoch: 0, release: [1, 0] }],
    ['1.0rc1', { epoch: 0, release: [1, 0], pre: { label: 'rc', number: 1 } }],
    ['1.0-ALPHA.2', { epoch: 0, release: [1, 0], pre: { label: 'a', number: 2 } }],
    ['1.0b', { epoch: 0, release: [1, 0], pre: { label: 'b', number: 0 } }],
    ['1.0c3', { epoch: 0, release: [1, 0], pre: { label: 'rc', number: 3 } }],
    ['1.0.post1', { epoch: 0, release: [1, 0], post: 1 }],
    ['1.0-1', { epoch: 0, release: [1, 0], post: 1 }],
    ['1.0.post-1', { epoch: 0, release: [1, 0], post: 1 }],
    ['1.0.rev', { epoch: 0, release: [1, 0], post: 0 }],
    ['1.0.dev3', { epoch: 0, release: [1, 0], dev: 3 }],
    ['2!1.0', { epoch: 2, release: [1, 0] }],
    ['1.0a1.post2.dev3+Ubuntu.1', { epoch: 0, release: [1, 0], pre: { label: 'a', number: 1 }, post: 2, dev: 3, local: 'ubuntu.1' }],
  ];
  for (const [text, expected] of cases) assert.deepEqual(v(text), expected, text);
});

test('rejects text that is not a PEP 440 version', () => {
  for (const text of ['', '1.2.*', 'latest', '1..2', '1.0+', 'a1.0', `1.${'0'.repeat(MAX_INPUT_LENGTH)}`, '99999999999999999999']) {
    assert.equal(parsePep440(text).ok, false, text);
  }
});

test('orders versions as PEP 440 does', () => {
  const ascending = ['1.0.dev1', '1.0a1.dev1', '1.0a1', '1.0a2', '1.0b1', '1.0rc1', '1.0', '1.0.post1.dev1', '1.0.post1', '1.0.1', '1.1', '2.0', '1!0.1'];
  for (let i = 1; i < ascending.length; i++) {
    const [lower, higher] = [ascending[i - 1] as string, ascending[i] as string];
    assert.equal(comparePep440(v(lower), v(higher)), -1, `${lower} < ${higher}`);
    assert.equal(comparePep440(v(higher), v(lower)), 1, `${higher} > ${lower}`);
  }
  assert.equal(comparePep440(v('1.0'), v('1.0.0')), 0);
  assert.equal(comparePep440(v('1.0+a'), v('1.0+b')), 0);
});

test('classifies a bump by the highest part that changed', () => {
  const cases: [from: string, to: string, kind: BumpKind][] = [
    ['1.4', '2.0', 'major'],
    ['1!1.0', '2!1.0', 'major'],
    ['1.4.2', '1.5', 'minor'],
    ['1.4.2', '1.4.3', 'patch'],
    ['1.2.3.4', '1.2.3.5', 'patch'],
    ['1.0', '1.0.post1', 'patch'],
    ['1.0rc1', '1.0', 'prerelease'],
    ['1.0.dev1', '1.0.dev2', 'prerelease'],
    ['1.0.dev1', '1.0.post1', 'prerelease'],
    ['1.0', '1.0.0', 'none'],
    ['2.0', '1.0', 'major'],
  ];
  for (const [from, to, kind] of cases) assert.equal(classifyPep440Bump(v(from), v(to)), kind, `${from} -> ${to}`);
});
