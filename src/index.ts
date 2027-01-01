/** BumpFix: Renovate opens the PR. BumpFix makes it green. */
export const VERSION = '0.0.0';

export * from './version/semver.ts';
export * from './version/pep440.ts';
export * from './bump/npm.ts';
export * from './bump/python.ts';
export * from './bump/detect.ts';
export * from './changelog/extract.ts';
export * from './verify/diff.ts';
export * from './verify/anticheat.ts';
export * from './logs/tsc.ts';
export * from './logs/jest.ts';
export * from './logs/pytest.ts';
export * from './recipes/recipe.ts';
export * from './recipes/match.ts';
export * from './recipes/codemod.ts';
export * from './report.ts';
export * from './pipeline.ts';
export * from './collect/logs.ts';
export * from './collect/changes.ts';
export * from './context/callsites.ts';
export * from './fix/ladder.ts';
export * from './fix/workspace.ts';
export * from './fix/edits.ts';
