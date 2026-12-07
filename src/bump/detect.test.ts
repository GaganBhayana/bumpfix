import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectUpgradePr,
  isManifestPath,
  MAX_CHANGED_FILES,
  parseUpgradeTitle,
  type PrFacts,
  type TitleBump,
  type UpgradeDetection,
} from './detect.ts';

function detect(pr: Partial<PrFacts>): UpgradeDetection {
  const result = detectUpgradePr({ authorLogin: 'octocat', title: 'Refactor', changedFiles: ['src/a.ts'], ...pr });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function errorOf(pr: unknown): string {
  const result = detectUpgradePr(pr as PrFacts);
  assert.equal(result.ok, false);
  return result.ok ? '' : result.error;
}

const LOCK = ['package.json', 'package-lock.json'];

test('a Dependabot PR that only touches manifests is an upgrade', () => {
  assert.deepEqual(detect({ authorLogin: 'dependabot[bot]', title: 'Bump react from 18.2.0 to 19.0.0', changedFiles: LOCK }), {
    isUpgrade: true,
    author: 'dependabot',
    title: { style: 'dependabot', name: 'react', group: false, from: '18.2.0', to: '19.0.0' },
    manifestsOnly: true,
    otherFiles: 0,
  });
});

test('each signal is enough on its own when only manifests changed', () => {
  const byAuthor = detect({ authorLogin: 'renovate[bot]', title: 'Weekly chores', changedFiles: LOCK });
  assert.equal(byAuthor.isUpgrade, true);
  assert.equal(byAuthor.author, 'renovate');
  assert.equal(byAuthor.title, null);

  const byTitle = detect({ authorLogin: 'alice', title: 'chore(deps): update dependency eslint to v9', changedFiles: LOCK });
  assert.equal(byTitle.isUpgrade, true);
  assert.equal(byTitle.author, null);
  assert.equal(byTitle.title?.name, 'eslint');
});

test('manifest-only changes without a bot or upgrade title need a manifest diff to confirm', () => {
  const result = detect({ authorLogin: 'alice', title: 'Tidy dependencies', changedFiles: ['package.json'] });
  assert.equal(result.manifestsOnly, true);
  assert.equal(result.isUpgrade, false);
});

test('a mixed PR that also changes source is not an upgrade, even from a bot', () => {
  const result = detect({
    authorLogin: 'renovate[bot]',
    title: 'Update dependency next to v15',
    changedFiles: ['package.json', 'pnpm-lock.yaml', 'src/app/page.tsx', 'README.md'],
  });
  assert.equal(result.author, 'renovate');
  assert.notEqual(result.title, null);
  assert.equal(result.manifestsOnly, false);
  assert.equal(result.otherFiles, 2);
  assert.equal(result.isUpgrade, false);
});

test('a pnpm catalog bump that changes the workspace file and lockfile is an upgrade', () => {
  const result = detect({
    authorLogin: 'renovate[bot]',
    title: 'Update dependency vitest to v3',
    changedFiles: ['pnpm-workspace.yaml', 'pnpm-lock.yaml'],
  });
  assert.equal(result.manifestsOnly, true);
  assert.equal(result.isUpgrade, true);
});

test('a PR with no changed files is not an upgrade', () => {
  const result = detect({ authorLogin: 'dependabot[bot]', title: 'Bump a from 1 to 2', changedFiles: [] });
  assert.equal(result.manifestsOnly, false);
  assert.equal(result.isUpgrade, false);
});

test('recognises bot logins in any case and the GraphQL app form', () => {
  const cases: [login: string, bot: UpgradeDetection['author']][] = [
    ['dependabot[bot]', 'dependabot'],
    ['Dependabot[bot]', 'dependabot'],
    ['app/dependabot', 'dependabot'],
    ['renovate[bot]', 'renovate'],
    ['RENOVATE[BOT]', 'renovate'],
    ['app/renovate', 'renovate'],
    ['dependabot', null],
    ['renovate', null],
    ['renovate-bot', null],
    ['github-actions[bot]', null],
    ['evil-dependabot[bot]', null],
    ['dependabot[bot] ', null],
  ];
  for (const [login, bot] of cases) {
    assert.equal(detect({ authorLogin: login, changedFiles: LOCK }).author, bot, login);
  }
});

test('parses Dependabot and Renovate title forms', () => {
  const dep = (name: string | null, from: string | null, to: string | null, group = false): TitleBump =>
    ({ style: 'dependabot', name, group, from, to });
  const ren = (name: string | null, to: string | null, group = false): TitleBump => ({ style: 'renovate', name, group, from: null, to });
  const cases: [title: string, want: TitleBump][] = [
    ['Bump lodash from 4.17.20 to 4.17.21', dep('lodash', '4.17.20', '4.17.21')],
    ['bump @types/node from 20.1.0 to 22.0.0 in /web', dep('@types/node', '20.1.0', '22.0.0')],
    ['chore(deps): bump requests from 2.31.0 to 2.32.3', dep('requests', '2.31.0', '2.32.3')],
    ['build(deps-dev): bump vitest from 1.6.0 to 2.0.0 in /packages/ui', dep('vitest', '1.6.0', '2.0.0')],
    ['[Security] Bump jinja2 from 3.1.3 to 3.1.4', dep('jinja2', '3.1.3', '3.1.4')],
    ['Bump braces from 3.0.2 to 3.0.3 in the npm_and_yarn group', dep('braces', '3.0.2', '3.0.3')],
    ['Bump braces from 3.0.2 to 3.0.3 in the npm_and_yarn group across 1 directory', dep('braces', '3.0.2', '3.0.3')],
    ['Bump undici from 6.19.2 to 6.21.1 in /web in the npm_and_yarn group across 2 directories', dep('undici', '6.19.2', '6.21.1')],
    ['Update pytest requirement from <8,>=7 to >=7,<9', dep('pytest', '<8,>=7', '>=7,<9')],
    ['build(deps): update requests requirement from ~=2.31 to ~=2.32 in /api', dep('requests', '~=2.31', '~=2.32')],
    ['Update react requirement from ^17.0.0 to ^18.0.0 in the react group', dep('react', '^17.0.0', '^18.0.0')],
    ['Bump the npm_and_yarn group across 1 directory with 2 updates', dep('npm_and_yarn', null, null, true)],
    ['Bump the dev-dependencies group in /api with 3 updates', dep('dev-dependencies', null, null, true)],
    ['Bump eslint and @typescript-eslint/parser', dep(null, null, null, true)],
    ['Bump a, b and c in /tools', dep(null, null, null, true)],
    ['Update dependency typescript to v5', ren('typescript', 'v5')],
    ['Update dependency typescript to v5.6.2', ren('typescript', 'v5.6.2')],
    ['chore(deps): update dependency express to ^5', ren('express', '^5')],
    ['fix(deps): update dependency django to v5.1 [SECURITY]', ren('django', 'v5.1')],
    ['Update react monorepo to v19 (major)', ren('react', 'v19', true)],
    ['Update babel packages to v8', ren('babel', 'v8', true)],
    ['Update module github.com/spf13/cobra to v1.8.1', ren('github.com/spf13/cobra', 'v1.8.1')],
    ['Update Node.js to v22', ren('Node.js', 'v22')],
    ['Update actions/checkout action to v4', ren('actions/checkout', 'v4')],
    ['Update all non-major dependencies', ren(null, null, true)],
    ['chore(deps): lock file maintenance', ren(null, null, true)],
    ['Pin dependencies', ren(null, null, true)],
  ];
  for (const [title, want] of cases) assert.deepEqual(parseUpgradeTitle(title), want, title);
});

test('rejects titles that are not upgrade titles', () => {
  for (const title of [
    'Add retry to the HTTP client',
    'Bump version to 1.2.0',
    'bump react from 18 to',
    'Update the README',
    'Update dependency',
    'Revert "Bump lodash from 4.17.20 to 4.17.21"',
    'Bump lodash from 4.17.20 to 4.17.21 and also fix the login bug',
    'Bump lodash from 4.17.20 to 4.17.21 in the npm_and_yarn group and fix CI',
    'Update pytest requirement to >=8',
    'Update the requirement from the old one to a new one',
    '',
  ]) {
    assert.equal(parseUpgradeTitle(title), null, title);
  }
});

test('matches manifests and lockfiles by exact file name at any depth', () => {
  for (const path of [
    'package.json', 'packages/a/package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'apps/web/pnpm-lock.yaml',
    'bun.lock', 'bun.lockb', 'pnpm-workspace.yaml', 'pyproject.toml', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'uv.lock', 'pdm.lock',
    'requirements.txt', 'requirements-dev.txt', 'requirements.in', 'svc/requirements_test.txt', 'requirements/base.txt', 'requirements/dev.in',
  ]) {
    assert.equal(isManifestPath(path), true, path);
  }
  for (const path of [
    'src/package.json.ts', 'package.json/evil', 'Package.json', 'package.json.bak', 'mypackage.json', 'docs/requirements.md',
    'requirements', 'requirements.txt.sh', 'notes/base.txt', 'pyproject.toml~', 'src/index.ts', '.github/workflows/ci.yml',
  ]) {
    assert.equal(isManifestPath(path), false, path);
  }
});

test('fails on malformed facts without echoing the untrusted value', () => {
  const secret = 'ghp_SECRETVALUE';
  const cases: [pr: unknown, want: RegExp][] = [
    [null, /must be an object/],
    [{ authorLogin: 1, title: '', changedFiles: [] }, /authorLogin/],
    [{ authorLogin: `dependabot[bot]\n${secret}`, title: '', changedFiles: [] }, /authorLogin/],
    [{ authorLogin: 'a', title: `Bump a from 1 to 2\n${secret}`, changedFiles: [] }, /title must be one line/],
    [{ authorLogin: 'a', title: `Bump​${secret}`, changedFiles: [] }, /title/],
    [{ authorLogin: 'a', title: 'x'.repeat(257), changedFiles: [] }, /at most 256/],
    [{ authorLogin: 'a', title: '', changedFiles: 'package.json' }, /changedFiles must be a list/],
    [{ authorLogin: 'a', title: '', changedFiles: Array(MAX_CHANGED_FILES + 1).fill('a') }, /at most 3000/],
    [{ authorLogin: 'a', title: '', changedFiles: ['package.json', 7] }, /changedFiles\[1\]/],
    [{ authorLogin: 'a', title: '', changedFiles: [''] }, /changedFiles\[0\]/],
    [{ authorLogin: 'a', title: '', changedFiles: [`package.json‮${secret}`] }, /changedFiles\[0\]/],
  ];
  for (const [pr, want] of cases) {
    const error = errorOf(pr);
    assert.match(error, want);
    assert.doesNotMatch(error, /SECRET/);
  }
});

test('stays fast on long adversarial titles', () => {
  const titles = [
    `Bump ${'a'.repeat(240)}`,
    `Bump ${'a, '.repeat(80)}`,
    `Update ${'x '.repeat(120)}`,
    `chore(${'('.repeat(40)}: ${'Bump the g group '.repeat(14)}`,
    `${' (major)'.repeat(30)} [security]`,
    `Bump a from 1 to 2${' in /x'.repeat(40)}`,
    `Update a requirement from 1 to 2${' in the g group'.repeat(15)}`,
  ];
  const start = performance.now();
  for (let i = 0; i < 200; i++) for (const title of titles) parseUpgradeTitle(title.slice(0, 256));
  assert.ok(performance.now() - start < 1000, 'title parsing should be linear');
  assert.equal(parseUpgradeTitle(`Bump ${'a'.repeat(300)} from 1 to 2`), null);
});
