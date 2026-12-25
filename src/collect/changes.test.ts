import { test } from 'node:test';
import assert from 'node:assert/strict';
import { http } from 'forge-core';
import type { HttpRequest } from 'forge-core/http';
import { collectChanges, normaliseGitHubUrl, tagVersion, type ChangesOptions } from './changes.ts';

const { FakeHttpClient, jsonResponse } = http;
type Routes = Record<string, unknown>;

/** Answers by exact URL; strings are raw bodies, other values JSON. Unknown URLs are 404. */
function server(routes: Routes) {
  return new FakeHttpClient((req: HttpRequest) => {
    if (!(req.url in routes)) return jsonResponse(404, { message: 'Not Found' });
    const body = routes[req.url];
    return typeof body === 'string' ? { status: 200, headers: {}, body } : jsonResponse(200, body);
  });
}

function opts(client: InstanceType<typeof FakeHttpClient>, extra: Partial<ChangesOptions> = {}): ChangesOptions {
  return { http: client, token: 'ghs_token', ...extra };
}

const rel = (tag: string, body: string, extra: Record<string, unknown> = {}) => ({ tag_name: tag, name: tag, body, draft: false, html_url: `https://github.com/acme/lib/releases/tag/${tag}`, ...extra });
const RELEASES = 'https://api.github.com/repos/acme/lib/releases?per_page=100&page=1';

test('npm: releases in (from, to] from the repository named by the registry', async () => {
  const client = server({
    'https://registry.npmjs.org/lib/3.0.0': { repository: { type: 'git', url: 'git+https://github.com/acme/lib.git' } },
    [RELEASES]: [rel('v3.0.0', '## Breaking\n- removed `get`'), rel('v2.1.0', 'minor'), rel('v2.0.0', 'old'), rel('v3.1.0', 'too new'), rel('v2.5.0', 'draft', { draft: true })],
  });
  const res = await collectChanges([{ ecosystem: 'npm', name: 'lib', from: '2.0.0', to: '3.0.0' }], opts(client));
  assert.ok(res.ok);
  const [pkg] = res.value;
  assert.equal(pkg?.status, 'found');
  assert.equal(pkg?.repository, 'acme/lib');
  assert.deepEqual(pkg?.entries.map((e) => [e.source, e.version, e.url]), [
    ['release', '3.0.0', 'https://github.com/acme/lib/releases/tag/v3.0.0'],
    ['release', '2.1.0', 'https://github.com/acme/lib/releases/tag/v2.1.0'],
  ]);
  assert.equal(client.requests[1]?.headers?.['authorization'], 'Bearer ghs_token');
  assert.equal(client.requests[0]?.headers?.['authorization'], undefined);
});

test('PyPI: project_urls Source picked, PEP 440 ordering', async () => {
  const client = server({
    'https://pypi.org/pypi/acme-lib/2.0/json': { info: { home_page: 'https://acme.dev', project_urls: { Homepage: 'https://acme.dev', Source: 'https://github.com/acme/lib' } } },
    [RELEASES]: [rel('2.0', 'two'), rel('2.0rc1', 'rc'), rel('1.9', 'old')],
  });
  const res = await collectChanges([{ ecosystem: 'pypi', name: 'acme-lib', from: '1.9', to: '2.0' }], opts(client));
  assert.ok(res.ok);
  assert.deepEqual(res.value[0]?.entries.map((e) => e.version), ['2.0', '2.0rc1']);
});

test('monorepo tags: only this package\'s name@version releases', async () => {
  const client = server({
    'https://registry.npmjs.org/@acme%2Fcore/1.1.0': { repository: { url: 'https://github.com/acme/lib', directory: 'packages/core' } },
    [RELEASES]: [rel('@acme/core@1.1.0', 'core'), rel('@acme/cli@1.1.0', 'cli'), rel('@acme/core@1.0.0', 'old')],
  });
  const res = await collectChanges([{ ecosystem: 'npm', name: '@acme/core', from: '1.0.0', to: '1.1.0' }], opts(client));
  assert.ok(res.ok);
  assert.deepEqual(res.value[0]?.entries.map((e) => e.body), ['core']);
  assert.equal(tagVersion('core@v2.0.0', 'core'), '2.0.0');
  assert.equal(tagVersion('nightly', 'core'), null);
});

test('no releases in range: CHANGELOG.md on the default branch is used', async () => {
  const changelog = '# Changelog\n\n## 3.0.0\n\n- BREAKING CHANGE: drop node 18\n\n## 2.0.0\n\n- old\n';
  const client = server({
    'https://registry.npmjs.org/lib/3.0.0': { repository: 'github:acme/lib' },
    [RELEASES]: [],
    'https://api.github.com/repos/acme/lib/contents/CHANGELOG.md': changelog,
  });
  const res = await collectChanges([{ ecosystem: 'npm', name: 'lib', from: '2.0.0', to: '3.0.0' }], opts(client));
  assert.ok(res.ok);
  const pkg = res.value[0];
  assert.equal(pkg?.status, 'found');
  assert.deepEqual(pkg?.entries.map((e) => [e.source, e.version, e.url]), [['changelog', '3.0.0', 'https://github.com/acme/lib/blob/HEAD/CHANGELOG.md']]);
  assert.equal(client.requests[2]?.headers?.['accept'], 'application/vnd.github.raw+json');
});

test('a non-GitHub repository is skipped with a reason and GitHub is never called', async () => {
  const client = server({ 'https://registry.npmjs.org/lib/3.0.0': { repository: { url: 'git+https://gitlab.com/acme/lib.git' } } });
  const res = await collectChanges([{ ecosystem: 'npm', name: 'lib', from: '2.0.0', to: '3.0.0' }], opts(client));
  assert.ok(res.ok);
  assert.equal(res.value[0]?.status, 'skipped');
  assert.match(res.value[0]?.reason ?? '', /no github\.com repository/);
  assert.equal(client.requests.length, 1);
});

test('an oversized release body is cut to the per-package cap and marked truncated', async () => {
  const client = server({
    'https://registry.npmjs.org/lib/3.0.0': { repository: 'acme/lib' },
    [RELEASES]: [rel('v3.0.0', 'x'.repeat(5000) + '\u202e\u0007'), rel('v2.5.0', 'dropped')],
  });
  const res = await collectChanges([{ ecosystem: 'npm', name: 'lib', from: '2.0.0', to: '3.0.0' }], opts(client, { maxTextPerPackage: 100 }));
  assert.ok(res.ok);
  const pkg = res.value[0];
  assert.equal(pkg?.truncated, true);
  assert.equal(pkg?.entries.length, 1);
  assert.equal(pkg?.entries[0]?.body, 'x'.repeat(100) + '…');
});

test('failure paths: registry 404, bad name, bad version, no repo and no changelog', async () => {
  const client = server({ 'https://registry.npmjs.org/lib/3.0.0': { repository: 'acme/lib' }, [RELEASES]: [] });
  const res = await collectChanges(
    [
      { ecosystem: 'npm', name: 'gone', from: '1.0.0', to: '2.0.0' },
      { ecosystem: 'npm', name: '../evil', from: '1.0.0', to: '2.0.0' },
      { ecosystem: 'npm', name: 'lib', from: 'latest', to: '3.0.0' },
      { ecosystem: 'npm', name: 'lib', from: '2.0.0', to: '3.0.0' },
    ],
    opts(client),
  );
  assert.ok(res.ok);
  assert.deepEqual(res.value.map((p) => p.status), ['skipped', 'skipped', 'skipped', 'none']);
  assert.match(res.value[0]?.reason ?? '', /HTTP 404/);
  assert.match(res.value[3]?.reason ?? '', /no CHANGELOG/);
});

test('normaliseGitHubUrl accepts GitHub forms only', () => {
  const ok = ['git+ssh://git@github.com/acme/lib.git', 'git@github.com:acme/lib.git', 'git://github.com/acme/lib', 'https://www.github.com/acme/lib/tree/main/x'];
  for (const u of ok) assert.deepEqual(normaliseGitHubUrl(u), { owner: 'acme', repo: 'lib' }, u);
  for (const u of ['https://github.com.evil.test/acme/lib', 'https://github.com:8443/a/b', 'https://github.com/acme', 'acme/lib', 'file:///github.com/a/b', 'https://github.com/a/..']) {
    assert.equal(normaliseGitHubUrl(u), null, u);
  }
  assert.deepEqual(normaliseGitHubUrl('acme/lib', true), { owner: 'acme', repo: 'lib' });
});
