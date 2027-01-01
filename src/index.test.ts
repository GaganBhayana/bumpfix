import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERSION } from './index.ts';

test('exports a semver version string', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test('exports the package.json bump diff', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.diffPackageJson, 'function');
  assert.deepEqual(bumpfix.DEPENDENCY_SECTIONS, ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']);
});

test('exports the Python manifest bump diff', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.diffRequirementsTxt, 'function');
  assert.equal(typeof bumpfix.diffPyprojectToml, 'function');
  assert.equal(typeof bumpfix.parsePep440, 'function');
  assert.equal(bumpfix.PYPROJECT_SECTION, 'project.dependencies');
});

test('exports upgrade PR detection', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.detectUpgradePr, 'function');
  assert.equal(typeof bumpfix.parseUpgradeTitle, 'function');
  assert.equal(typeof bumpfix.isManifestPath, 'function');
});

test('exports changelog section extraction', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.extractChangelogSections, 'function');
  assert.equal(bumpfix.MAX_CHANGELOG_SECTIONS, 500);
});

test('exports the anti-cheat verifier', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.verifyFixDiff, 'function');
  assert.equal(typeof bumpfix.parseUnifiedDiff, 'function');
  assert.equal(bumpfix.DEFAULT_MAX_CHANGED_LINES, 300);
});

test('exports the tsc log parser', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.parseTscLog, 'function');
  assert.equal(bumpfix.MAX_TSC_DIAGNOSTICS, 1000);
});

test('exports the Jest and Vitest log parser', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.parseJestLog, 'function');
  assert.equal(bumpfix.MAX_TEST_FAILURES, 1000);
});

test('exports the recipe schema and matcher', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.validateRecipe, 'function');
  assert.equal(typeof bumpfix.parseRecipeJson, 'function');
  assert.equal(typeof bumpfix.matchRecipes, 'function');
});

test('exports the fix summary renderer', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.renderCommitMessage, 'function');
  assert.equal(typeof bumpfix.renderPrComment, 'function');
  assert.equal(bumpfix.REPORT_MARKER, '<!-- bumpfix:summary -->');
});

test('exports the pipeline skeleton', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.runPipeline, 'function');
});

test('exports the call-site finder', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.findCallSites, 'function');
  assert.equal(typeof bumpfix.diagnosticNames, 'function');
  assert.equal(typeof bumpfix.isScannedPath, 'function');
});

test('exports the fix ladder and the copy workspace', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.runFixLadder, 'function');
  assert.equal(typeof bumpfix.createFixLadder, 'function');
  assert.equal(typeof bumpfix.createCopyWorkspace, 'function');
  assert.equal(typeof bumpfix.parseLogDiagnostics, 'function');
  assert.equal(bumpfix.DEFAULT_MAX_ATTEMPTS, 3);
});

test('exports codemod recipe validation and literal edits', async () => {
  const bumpfix = await import('./index.ts');
  assert.equal(typeof bumpfix.parseCodemodJson, 'function');
  assert.equal(typeof bumpfix.validateCodemod, 'function');
  assert.equal(typeof bumpfix.applyLiteralEdits, 'function');
  assert.equal(typeof bumpfix.checkEditTarget, 'function');
});
