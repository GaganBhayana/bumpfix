import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  extractChangelogSections,
  MAX_BREAKING_ITEMS,
  MAX_CHANGELOG_LENGTH,
  MAX_CHANGELOG_SECTIONS,
  MAX_SECTION_LENGTH,
  type ChangelogSections,
} from './extract.ts';

function fixture(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/changelog/${name}`, import.meta.url), 'utf8');
}

function extract(text: string, from: string, to: string): ChangelogSections {
  const result = extractChangelogSections(text, from, to);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const versions = (value: ChangelogSections): string[] => value.sections.map((s) => s.version);

function failure(text: unknown, from: unknown, to: unknown): string {
  const result = extractChangelogSections(text as string, from as string, to as string);
  assert.equal(result.ok, false);
  return result.ok ? '' : result.error;
}

test('reads a Keep a Changelog file, skipping [Unreleased]', () => {
  const value = extract(fixture('keep-a-changelog.md'), '1.9.0', '2.1.0');
  assert.deepEqual(value, {
    sections: [
      {
        version: '2.1.0',
        heading: '[2.1.0] - 2024-03-02',
        date: '2024-03-02',
        line: 10,
        body: '### Added\n- `retry` option for `connect()`.',
        breaking: [],
      },
      {
        version: '2.0.0',
        heading: '[2.0.0] - 2024-02-01',
        date: '2024-02-01',
        line: 15,
        body: '### Removed\n- **Breaking**: dropped Node 16 support.\n\n### Changed\n- The default timeout is now 30 seconds.',
        breaking: ['**Breaking**: dropped Node 16 support.'],
      },
    ],
    missing: [],
    truncated: false,
  });
});

test('leaves an anchor line above the next heading out of the body', () => {
  const text = [
    '<a name="2.4.0"></a>',
    '# [2.4.0](https://github.com/o/r/compare/v2.3.0...v2.4.0) (2024-03-01)',
    '',
    '* feat: other',
    '',
    '<a name="2.3.0"></a>',
    '# [2.3.0](https://github.com/o/r/compare/v2.2.0...v2.3.0) (2024-02-01)',
    '',
    '* x',
  ].join('\n');
  const value = extract(text, '2.2.0', '2.4.0');
  assert.deepEqual(value.sections.map((s) => [s.version, s.body]), [['2.4.0', '* feat: other'], ['2.3.0', '* x']]);
});

test('drops the link definitions at the end of the file from the last section', () => {
  const value = extract(fixture('keep-a-changelog.md'), '1.8.0', '1.9.0');
  assert.deepEqual(value.missing, ['from']);
  assert.equal(value.sections.length, 1);
  assert.equal(value.sections[0]!.body, '### Fixed\n- Handle empty input.');
});

test('reads release-please output with linked headings at mixed levels and a breaking sub-heading', () => {
  const value = extract(fixture('release-please.md'), '2.4.0', '3.0.0');
  assert.deepEqual(versions(value), ['3.0.0', '2.4.1']);
  const [major, patch] = value.sections;
  assert.equal(major!.line, 3);
  assert.equal(major!.date, '2024-05-01');
  assert.equal(major!.heading, '[3.0.0](https://github.com/acme/widget/compare/v2.4.1...v3.0.0) (2024-05-01)');
  assert.deepEqual(major!.breaking, ['**api:** `connect()` now returns a promise.', 'drop support for Node 18']);
  // The `#` heading of 3.0.0 ends at the `##` heading of 2.4.1, because that is a version.
  assert.ok(major!.body.endsWith('([abc1234](https://github.com/acme/widget/commit/abc1234))'));
  assert.ok(!major!.body.includes('2.4.1'));
  assert.equal(patch!.date, '2024-04-02');
  assert.deepEqual(patch!.breaking, []);
  assert.deepEqual(value.missing, []);
});

test('recognises each heading style', () => {
  const cases: [heading: string, date: string | null][] = [
    ['## 2.0.0', null],
    ['## [2.0.0] - 2024-01-01', '2024-01-01'],
    ['## [2.0.0]-2024-01-01', '2024-01-01'],
    ['# v2.0.0', null],
    ['### V2.0.0 (2024-01-01)', '2024-01-01'],
    ['###### 2.0.0', null],
    ['## [2.0.0](https://github.com/o/r/compare/v1.0.0...v2.0.0) (2024-01-01)', '2024-01-01'],
    ['## [v2.0.0](https://github.com/o/r/releases/tag/2020-02-02) - 2024-01-01', '2024-01-01'],
    ['## [2.0.0][] - 2024-01-01', '2024-01-01'],
    ['## [2.0.0][v2] (2024-01-01)', '2024-01-01'],
    ['## 2.0.0 / 2024-01-01', '2024-01-01'],
    ['## 2.0.0 (2024-13-01, 2024-12-31)', '2024-12-31'],
    ['## 2.0.0 (20240-01-01)', null],
    ['## 2.0.0: The big one', null],
    ['## Version 2.0.0', null],
    ['## release v2.0.0 — 2024-01-01', '2024-01-01'],
    ['## <a name="2.0.0"></a>2.0.0 (2024-01-01)', '2024-01-01'],
    ['## <small>2.0.0 (2024-01-01)</small>', '2024-01-01'],
    ['## <small>[2.0.0](https://github.com/o/r/compare/v1.0.0...v2.0.0) (2024-01-01)</small>', '2024-01-01'],
    ['## 2.0.0 ##', null],
    ['   ## 2.0.0', null],
    ['##\t2.0.0', null],
    ['2.0.0\n=====', null],
    ['v2.0.0 (2024-01-01)\n---', '2024-01-01'],
    ['## 2.0.0+build.7', null],
  ];
  for (const [heading, date] of cases) {
    const text = `# Changelog\n\n${heading}\n\n- New thing.\n\n## 1.0.0\n\n- Old thing.\n`;
    const value = extract(text, '1.0.0', '2.0.0');
    assert.equal(value.sections.length, 1, heading);
    const section = value.sections[0]!;
    assert.equal(section.version, heading.includes('+build.7') ? '2.0.0+build.7' : '2.0.0', heading);
    assert.equal(section.date, date, heading);
    assert.equal(section.line, 3, heading);
    assert.equal(section.body, '- New thing.', heading);
    assert.deepEqual(value.missing, [], heading);
  }
});

test('does not take other headings for versions', () => {
  const headings = [
    '## [Unreleased]',
    '## Unreleased',
    '## 2.x',
    '## 2.0',
    '## 2.0.0.1',
    '## 02.0.0',
    '## my-package@2.0.0',
    '## Upgrading to 2.0.0',
    '## [2.0.0',
    '## 2.0.0]',
    '## 2.0.0beta',
    '#2.0.0',
    '####### 2.0.0',
    '    ## 2.0.0',
    '> ## 2.0.0',
    '- ## 2.0.0',
    '- 2.0.0\n---',
    'Intro text\n2.0.0\n=====',
    '## 99999999999999999999.0.0',
  ];
  for (const heading of headings) {
    const value = extract(`# Changelog\n\n${heading}\n\n- Change.\n`, '1.0.0', '3.0.0');
    assert.deepEqual(value, { sections: [], missing: ['from', 'to'], truncated: false }, heading);
  }
});

test('reports which bounds have no heading without failing', () => {
  const text = '## 3.0.0\n\n- c\n\n## 2.0.0\n\n- b\n\n## 1.0.0\n\n- a\n';
  const cases: [from: string, to: string, expected: string[], missing: string[]][] = [
    ['1.0.0', '3.0.0', ['3.0.0', '2.0.0'], []],
    ['0.9.0', '3.0.0', ['3.0.0', '2.0.0', '1.0.0'], ['from']],
    ['1.0.0', '4.0.0', ['3.0.0', '2.0.0'], ['to']],
    ['1.5.0', '2.5.0', ['2.0.0'], ['from', 'to']],
    ['3.0.0', '3.1.0', [], ['to']],
    ['4.0.0', '5.0.0', [], ['from', 'to']],
    ['2.0.0', '2.0.0', [], []],
    ['v1.0.0', 'v2.0.0', ['2.0.0'], []],
  ];
  for (const [from, to, expected, missing] of cases) {
    const value = extract(text, from, to);
    assert.deepEqual(versions(value), expected, `${from}..${to}`);
    assert.deepEqual(value.missing, missing, `${from}..${to}`);
  }
});

test('returns no sections for an empty changelog or one with no version headings', () => {
  for (const text of ['', '\n\n', '\uFEFF', '# Changelog\n\nNothing yet.\n']) {
    assert.deepEqual(extract(text, '1.0.0', '2.0.0'), { sections: [], missing: ['from', 'to'], truncated: false });
  }
});

test('fails for invalid or reversed bounds, non-strings and oversized input', () => {
  assert.match(failure('', '1.0', '2.0.0'), /^from: invalid version "1\.0"$/);
  assert.match(failure('', '1.0.0', 'latest'), /^to: invalid version "latest"$/);
  assert.match(failure('', '1.0.0', '2.0.0\n## evil'), /^to: invalid version "2\.0\.0\\n## evil"$/);
  assert.match(failure('', '1.0.0', 'x'.repeat(300)), /^to: version longer than 256 characters$/);
  assert.equal(failure('', '2.0.0', '1.0.0'), 'from 2.0.0 is greater than to 1.0.0');
  assert.equal(failure('', '2.0.0', '2.0.0-rc.1'), 'from 2.0.0 is greater than to 2.0.0-rc.1');
  assert.equal(failure(null, '1.0.0', '2.0.0'), 'the changelog must be a string');
  assert.equal(failure('', 1, '2.0.0'), 'from and to must be strings');
  assert.match(failure('x'.repeat(MAX_CHANGELOG_LENGTH + 1), '1.0.0', '2.0.0'), /longer than/);
});

test('orders prereleases by semver and ignores build metadata in bounds', () => {
  const text = [
    '## 2.0.0',
    '- Final.',
    '## 2.0.0-rc.1',
    '- Release candidate.',
    '## 2.0.0-beta.10',
    '- Beta 10.',
    '## 2.0.0-beta.2',
    '- Beta 2.',
    '## 1.9.0',
    '- Old.',
  ].join('\n');
  assert.deepEqual(versions(extract(text, '1.9.0', '2.0.0')), ['2.0.0', '2.0.0-rc.1', '2.0.0-beta.10', '2.0.0-beta.2']);
  assert.deepEqual(versions(extract(text, '2.0.0-beta.2', '2.0.0-rc.1')), ['2.0.0-rc.1', '2.0.0-beta.10']);
  assert.deepEqual(versions(extract(text, '1.9.0', '1.9.1')), []);
  const built = extract(text, '1.9.0+ci.1', '2.0.0+sha.abc');
  assert.deepEqual(versions(built), ['2.0.0', '2.0.0-rc.1', '2.0.0-beta.10', '2.0.0-beta.2']);
  assert.deepEqual(built.missing, []);
});

test('sorts versions newest first whatever the file order, and keeps the first of duplicate headings', () => {
  const text = '## 1.1.0\n- a\n## 2.0.0\n- first\n## 1.2.0\n- c\n## 2.0.0\n- second\n## v2.0.0+other\n- third\n';
  const value = extract(text, '1.0.0', '2.0.0');
  assert.deepEqual(versions(value), ['2.0.0', '1.2.0', '1.1.0']);
  assert.equal(value.sections[0]!.body, '- first');
  assert.equal(value.sections[0]!.line, 3);
  assert.deepEqual(value.missing, ['from']);
});

test('ends a section at the next version heading or a non-version heading of the same or a higher level', () => {
  const text = [
    '# Changelog',
    '## 2.0.0',
    '### Features',
    '#### Details',
    '- Detail.',
    '## Older releases',
    'See the wiki.',
    '## 1.5.0',
    '- Mid.',
    '# Appendix',
    'Not part of 1.5.0.',
    '### 1.2.0',
    '- Nested level.',
    '## Notes',
    'Ends 1.2.0.',
  ].join('\n');
  const value = extract(text, '1.0.0', '2.0.0');
  assert.deepEqual(
    value.sections.map((s) => [s.version, s.body]),
    [
      ['2.0.0', '### Features\n#### Details\n- Detail.'],
      ['1.5.0', '- Mid.'],
      ['1.2.0', '- Nested level.'],
    ],
  );
});

test('ignores headings in fenced code blocks and HTML comments but keeps them in the body', () => {
  const text = [
    '## 2.0.0',
    '- Migrate like this:',
    '  ```md',
    '  ## 1.5.0',
    '  ```',
    '~~~~',
    '## 1.6.0',
    '~~~ still inside: a shorter fence does not close',
    '~~~~',
    '<!--',
    '## 1.7.0',
    '-->',
    '```not a fence because of the ` in its info string',
    '## 1.0.0',
    '- Old.',
  ].join('\n');
  const value = extract(text, '0.1.0', '2.0.0');
  assert.deepEqual(versions(value), ['2.0.0', '1.0.0']);
  assert.ok(value.sections[0]!.body.includes('## 1.6.0'));
  assert.ok(value.sections[0]!.body.includes('## 1.7.0'));
});

test('treats everything after an unclosed fence as code, as CommonMark does', () => {
  const value = extract('## 2.0.0\n```\n## 1.5.0\n- x\n', '1.0.0', '2.0.0');
  assert.deepEqual(versions(value), ['2.0.0']);
});

test('reads CRLF and lone CR line endings and a byte order mark', () => {
  const lf = fixture('keep-a-changelog.md');
  const expected = extract(lf, '1.0.0', '3.0.0');
  assert.deepEqual(extract(`\uFEFF${lf.replace(/\n/g, '\r\n')}`, '1.0.0', '3.0.0'), expected);
  assert.deepEqual(extract(lf.replace(/\n/g, '\r'), '1.0.0', '3.0.0'), expected);
  assert.deepEqual(versions(expected), ['2.1.0', '2.0.0', '1.9.0']);
});

test('flags breaking items by marker', () => {
  const breaking = [
    'BREAKING CHANGE: `init()` was removed.',
    'BREAKING CHANGES: see below.',
    'Removed `init()` (BREAKING-CHANGE).',
    'BREAKING: `init()` was removed.',
    'Breaking: `init()` was removed.',
    'breaking change: `init()` was removed.',
    '**Breaking** `init()` was removed.',
    '**BREAKING CHANGE**: `init()` was removed.',
    '__Breaking:__ `init()` was removed.',
    '[BREAKING] `init()` was removed.',
    'Removed `init()` (breaking)',
    'feat!: remove `init()`',
    'fix(api)!: rename `init()`',
    'abc1234: refactor!: drop the CommonJS build',
    '**api:** feat(core)!: drop Node 18',
    '💥 Removed `init()`.',
    ':boom: Removed `init()`.',
  ];
  const plain = [
    'Fixed a breaking regression in `init()`.',
    'Non-breaking change to `init()`.',
    'feat: add `init()`',
    'fix(api): handle empty input',
    'Wow!: this is not a commit type',
    'Breaking news: nothing',
    'feature!: not a conventional type we know',
  ];
  const body = [...breaking, ...plain].map((item) => `- ${item}`).join('\n');
  const value = extract(`## 2.0.0\n\n${body}\n`, '1.0.0', '2.0.0');
  assert.deepEqual(value.sections[0]!.breaking, breaking);
});

test('flags every item under a breaking sub-heading or bold label until the scope ends', () => {
  const text = [
    '## 2.0.0',
    '### ⚠ BREAKING CHANGES',
    '* drop support for Node 18',
    '* **api:** `connect()` now returns a promise; callers',
    '  must `await` it.',
    '',
    'This release also renames the package',
    'entry point.',
    '```js',
    'BREAKING CHANGE: inside code is ignored',
    '```',
    '#### Migration',
    '- Run the codemod.',
    '### Features',
    '- add `disconnect()`',
    '- feat!: flagged by its own marker',
    '### Non-breaking changes',
    '- tidy up',
    '#### :boom: Breaking Change',
    '- removed `legacy()`',
    '### Major Changes',
    '- abc1234: removed `old()`',
    '### Patch Changes',
    '- def5678: fixed `new()`',
    '**Breaking changes:**',
    '- the CLI exits with 2 on usage errors',
    '**Fixes**',
    '- handle empty input',
    '### Bug Fixes',
    '- not breaking',
  ].join('\n');
  const value = extract(text, '1.0.0', '2.0.0');
  assert.deepEqual(value.sections[0]!.breaking, [
    'drop support for Node 18',
    '**api:** `connect()` now returns a promise; callers must `await` it.',
    'This release also renames the package entry point.',
    'Run the codemod.',
    'feat!: flagged by its own marker',
    'removed `legacy()`',
    'abc1234: removed `old()`',
    'the CLI exits with 2 on usage errors',
  ]);
});

test('keeps breaking scope per section', () => {
  const text = '## 2.0.0\n### Breaking Changes\n- a\n## 1.5.0\n- b\n';
  const value = extract(text, '1.0.0', '2.0.0');
  assert.deepEqual(
    value.sections.map((s) => s.breaking),
    [['a'], []],
  );
});

test('caps sections, bodies and breaking items', () => {
  const many = Array.from({ length: MAX_CHANGELOG_SECTIONS + 20 }, (_, i) => `## 1.0.${i}\n- change ${i}`).join('\n');
  const value = extract(many, '0.1.0', '2.0.0');
  assert.equal(value.truncated, true);
  assert.equal(value.sections.length, MAX_CHANGELOG_SECTIONS);
  assert.equal(value.sections[0]!.version, `1.0.${MAX_CHANGELOG_SECTIONS + 19}`);

  const huge = extract(`## 2.0.0\n${'- line\n'.repeat(MAX_SECTION_LENGTH)}`, '1.0.0', '2.0.0');
  const body = huge.sections[0]!.body;
  assert.equal(body.length, MAX_SECTION_LENGTH);
  assert.ok(body.endsWith('…'));

  const emoji = extract(`## 2.0.0\n${'😀'.repeat(MAX_SECTION_LENGTH)}`, '1.0.0', '2.0.0').sections[0]!.body;
  assert.ok(emoji.endsWith('😀…'), 'does not split a surrogate pair');

  const items = extract(`## 2.0.0\n${'- BREAKING: x\n'.repeat(MAX_BREAKING_ITEMS + 5)}`, '1.0.0', '2.0.0');
  assert.equal(items.sections[0]!.breaking.length, MAX_BREAKING_ITEMS);

  const longItem = extract(`## 2.0.0\n- BREAKING: ${'word '.repeat(10_000)}`, '1.0.0', '2.0.0').sections[0]!.breaking[0]!;
  assert.ok(longItem.length <= 2000 && longItem.endsWith('…'));
});

test('stays linear on hostile input', () => {
  const hostile = [
    `## ${'#'.repeat(100_000)}x`,
    `## 1.0.0${' '.repeat(100_000)}#x`,
    `## [${'1.'.repeat(50_000)}`,
    `## <a ${'x'.repeat(100_000)}`,
    `- ${'**'.repeat(50_000)}x`,
    `${'* '.repeat(50_000)}x`,
    `${'`'.repeat(100_000)}\``,
    `**${'a'.repeat(100_000)}`,
    `- feat(${'('.repeat(100_000)}`,
    `[${']'.repeat(100_000)}`,
    `## 1.0.0 ${'1'.repeat(100_000)}`,
  ].join('\n');
  const start = performance.now();
  const result = extractChangelogSections(`## 2.0.0\n${hostile}\n`.repeat(3), '0.1.0', '2.0.0');
  assert.equal(result.ok, true);
  const headings = extractChangelogSections('## 1.0.1\n- BREAKING: x\n'.repeat(160_000), '0.1.0', '2.0.0');
  assert.equal(headings.ok, true);
  assert.ok(performance.now() - start < 3000, `took ${performance.now() - start} ms`);
});
