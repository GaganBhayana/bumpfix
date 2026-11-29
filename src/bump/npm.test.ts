import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatVersion } from '../version/semver.ts';
import { diffPackageJson, diffPackageJsonText, lowestVersion, type DependencyChange } from './npm.ts';

function diff(before: unknown, after: unknown): DependencyChange[] {
  const result = diffPackageJson(before, after);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function errorOf(result: ReturnType<typeof diffPackageJson>): string {
  assert.equal(result.ok, false);
  return result.ok ? '' : result.error;
}

const deps = (dependencies: Record<string, string>) => ({ name: 'app', version: '1.0.0', dependencies });

test('reports a changed package with both specs and lowest versions', () => {
  assert.deepEqual(diff(deps({ react: '^18.2.0' }), deps({ react: '^19.0.0' })), [
    { name: 'react', section: 'dependencies', from: '^18.2.0', to: '^19.0.0', kind: 'major', fromVersion: '18.2.0', toVersion: '19.0.0' },
  ]);
});

test('classifies each kind of spec change', () => {
  const cases: [from: string, to: string, kind: DependencyChange['kind']][] = [
    ['^1.2.3', '^2.0.0', 'major'],
    ['^1.2.3', '^1.3.0', 'minor'],
    ['~1.2.3', '~1.2.4', 'patch'],
    ['1.2.3', '1.2.4', 'patch'],
    ['^1.0.0-beta.1', '^1.0.0-beta.2', 'prerelease'],
    ['^1.0.0-rc.1', '^1.0.0', 'prerelease'],
    ['1.x', '2.x', 'major'],
    ['>=1.2.0 <2.0.0', '>=1.4.0 <2.0.0', 'minor'],
    ['^0.3.1', '^0.4.0', 'minor'],
    ['^2.0.0', '^1.9.0', 'downgrade'],
    ['^1.0.0', '^1.0.0-rc.1', 'downgrade'],
    ['^0.0.0', '^0.0.1', 'patch'],
    ['0.0.x', '0.1.x', 'minor'],
    ['^1.2.3', '^1.2.3 || 0.0.x', 'downgrade'],
    ['^1.2.3', '~1.2.3', 'range'],
    ['1.2.3', '^1.2.3', 'range'],
    ['^1.2.3', '^1.2.3 || ^2.0.0', 'range'],
    ['*', '^1.0.0', 'range'],
    ['^1.0.0', '', 'range'],
    ['latest', '^2.0.0', 'unknown'],
    ['^1.0.0', 'github:acme/widget#v2', 'unknown'],
    ['workspace:^1.0.0', 'workspace:^1.1.0', 'unknown'],
    ['file:../lib', '^1.0.0', 'unknown'],
    ['1.2.3 - 2.0.0', '1.3.0 - 2.0.0', 'unknown'], // hyphen ranges are not parsed yet
  ];
  for (const [from, to, kind] of cases) {
    const [change] = diff(deps({ pkg: from }), deps({ pkg: to }));
    assert.equal(change?.kind, kind, `${from} -> ${to}`);
  }
});

test('reports added and removed packages with null on the missing side', () => {
  const changes = diff(deps({ old: '^1.0.0', kept: '^1.0.0' }), deps({ kept: '^1.0.0', fresh: '~2.1.0' }));
  assert.deepEqual(changes, [
    { name: 'fresh', section: 'dependencies', from: null, to: '~2.1.0', kind: 'added', toVersion: '2.1.0' },
    { name: 'old', section: 'dependencies', from: '^1.0.0', to: null, kind: 'removed', fromVersion: '1.0.0' },
  ]);
});

test('covers all four sections, in section then name order', () => {
  const before = {
    dependencies: { b: '1.0.0', a: '1.0.0' },
    devDependencies: { typescript: '^5.8.0' },
    peerDependencies: { react: '^18.0.0' },
    optionalDependencies: { fsevents: '^2.3.2' },
  };
  const after = {
    dependencies: { b: '1.0.1', a: '1.1.0' },
    devDependencies: { typescript: '^5.9.0' },
    peerDependencies: { react: '^18.0.0 || ^19.0.0' },
    optionalDependencies: { fsevents: '^2.3.3' },
  };
  assert.deepEqual(
    diff(before, after).map((c) => `${c.section}:${c.name}:${c.kind}`),
    [
      'dependencies:a:minor',
      'dependencies:b:patch',
      'devDependencies:typescript:minor',
      'peerDependencies:react:range',
      'optionalDependencies:fsevents:patch',
    ],
  );
});

test('a package moving between sections is removed from one and added to the other', () => {
  const changes = diff({ dependencies: { jest: '^29.0.0' } }, { devDependencies: { jest: '^29.0.0' } });
  assert.deepEqual(
    changes.map((c) => `${c.section}:${c.kind}`),
    ['dependencies:removed', 'devDependencies:added'],
  );
});

test('ignores unchanged specs, whitespace-only edits and non-dependency fields', () => {
  const before = { version: '1.0.0', scripts: { test: 'node --test' }, dependencies: { a: '^1.0.0', b: '^2.0.0' } };
  const after = { version: '2.0.0', scripts: { test: 'vitest' }, dependencies: { a: ' ^1.0.0 ', b: '^2.0.0' } };
  assert.deepEqual(diff(before, after), []);
});

test('a new or deleted package.json is diffed against an empty one', () => {
  assert.deepEqual(
    diff(undefined, deps({ a: '^1.0.0' })).map((c) => c.kind),
    ['added'],
  );
  assert.deepEqual(
    diff(deps({ a: '^1.0.0' }), null).map((c) => c.kind),
    ['removed'],
  );
  assert.deepEqual(diff({ name: 'x' }, { name: 'x' }), []);
});

test('npm aliases compare the aliased ranges, and a changed target is unknown', () => {
  const [bump] = diff(deps({ lodash: 'npm:lodash-es@^4.17.20' }), deps({ lodash: 'npm:lodash-es@^4.17.21' }));
  assert.equal(bump?.kind, 'patch');
  assert.equal(bump?.toVersion, '4.17.21');
  const [scoped] = diff(deps({ x: 'npm:@acme/x@^1.0.0' }), deps({ x: 'npm:@acme/x@^2.0.0' }));
  assert.equal(scoped?.kind, 'major');
  const [swapped] = diff(deps({ x: 'npm:a@^1.0.0' }), deps({ x: 'npm:b@^1.0.0' }));
  assert.equal(swapped?.kind, 'unknown');
  const [bare] = diff(deps({ x: 'npm:a' }), deps({ x: 'npm:a@^1.0.0' }));
  assert.equal(bare?.kind, 'unknown');
  assert.equal(bare?.fromVersion, undefined);
});

test('package names like __proto__ are plain data', () => {
  const before = JSON.parse('{"dependencies": {"__proto__": "^1.0.0", "constructor": "^1.0.0"}}') as unknown;
  const after = JSON.parse('{"dependencies": {"__proto__": "^2.0.0", "constructor": "^1.0.0"}}') as unknown;
  assert.deepEqual(
    diff(before, after).map((c) => `${c.name}:${c.kind}`),
    ['__proto__:major'],
  );
});

test('rejects manifests and sections that are not objects, and non-string specs', () => {
  assert.match(errorOf(diffPackageJson([], {})), /old package\.json is not a JSON object/);
  assert.match(errorOf(diffPackageJson({}, 'text')), /new package\.json is not a JSON object/);
  assert.match(errorOf(diffPackageJson({ dependencies: ['a'] }, {})), /"dependencies" is not an object/);
  assert.match(errorOf(diffPackageJson({}, { devDependencies: { a: 1 } })), /spec for "a" is not a string/);
  assert.match(errorOf(diffPackageJson({}, { dependencies: { '': '1.0.0' } })), /invalid package name/);
  const longName = 'n'.repeat(300);
  const message = errorOf(diffPackageJson({}, { dependencies: { [longName]: '1.0.0' } }));
  assert.ok(message.length < 200, 'long names are cut in the message');
  assert.deepEqual(diff({ dependencies: undefined }, {}), []);
});

test('diffPackageJsonText parses text, strips a BOM and hides parser details', () => {
  const result = diffPackageJsonText('\uFEFF{"dependencies":{"a":"1.0.0"}}', '{"dependencies":{"a":"1.1.0"}}');
  assert.ok(result.ok);
  assert.equal(result.value[0]?.kind, 'minor');
  const bad = diffPackageJsonText('{"dependencies": {"a": "1.0.0", SECRET', '{}');
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.error, 'old package.json is not valid JSON');
  }
  const added = diffPackageJsonText(undefined, '{"dependencies":{"a":"1.0.0"}}');
  assert.ok(added.ok && added.value[0]?.kind === 'added');
  const huge = diffPackageJsonText('{}', ' '.repeat(2 * 1024 * 1024 + 1));
  assert.equal(huge.ok, false);
});

test('lowestVersion finds the floor of a range', () => {
  const cases: [spec: string, lowest: string | undefined][] = [
    ['^1.2.3', '1.2.3'],
    ['~1.2', '1.2.0'],
    ['1.x', '1.0.0'],
    ['>=1.0.0 <2.0.0', '1.0.0'],
    ['^2.0.0 || ^1.5.0', '1.5.0'],
    ['>1.2.3', '1.2.3'],
    ['=3.0.0-rc.1', '3.0.0-rc.1'],
    ['*', undefined],
    ['<2.0.0', undefined],
    ['^0.0.0', '0.0.0'],
    ['0.0.x', '0.0.0'],
    ['>=0.0.0', undefined],
    ['', undefined],
    ['latest', undefined],
    ['npm:other@^4.1.0', '4.1.0'],
  ];
  for (const [spec, expected] of cases) {
    const lowest = lowestVersion(spec);
    assert.equal(lowest === undefined ? undefined : formatVersion(lowest), expected, spec);
  }
});
