# BumpFix plan

**Renovate opens the PR. BumpFix makes it green.**

BumpFix watches dependency-upgrade PRs (Renovate, Dependabot or manual bumps) that fail CI. It gathers what changed between the versions, applies known fixes first, lets an agent fix the rest inside the failing area, reruns the checks, and pushes a commit with an explanation. Every successful fix becomes a reusable recipe in a public library.

## Why

Major upgrades fail and sit for months; dependency debt becomes security debt. Renovate and Dependabot don't fix code. No well-known open-source tool closes that gap.

## Functional requirements

MVP (launch 12 Apr 2027):

1. Detect upgrade PRs: author is Renovate or Dependabot, or the diff only bumps versions in manifests and lockfiles. Parse which packages moved from which version to which.
2. Ecosystems: npm/pnpm/yarn (`package.json`) and Python (`pyproject.toml`, `requirements*.txt`) first.
3. Read the failing CI log and extract errors (TypeScript, ESLint, Jest/Vitest, pytest, mypy, import errors) into structured diagnostics with file and line.
4. Gather change context: release notes and changelog sections between the two versions, migration guides, and the call sites of APIs named in errors.
5. Fix in layers: (a) recipes from the library, (b) deterministic codemods, (c) an agent limited to files in diagnostics, with up to N attempts and a budget.
6. Verify: build, type-check and tests must pass; block "fixes" that delete or skip tests, loosen types to `any`, or exceed a diff budget.
7. Commit to the upgrade branch with a summary: what broke, which recipe or step fixed it, evidence, checks that passed.
8. Recipe capture: successful fixes become candidate recipes (package, version range, symptom pattern, fix pattern), reviewed before publishing.

Later: Maven/Gradle, Go, Cargo; risk lanes per package type; batch upgrades across repos; a public "what broke this week" report; recipe site with SEO pages.

## Non-functional requirements

| Area | Requirement |
| --- | --- |
| Safety | Never merges. Writes only to the upgrade branch. Commits clearly labelled as automated |
| Honesty | A fix counts only if all checks pass; anti-cheat checks (no deleted tests, no new `any`, no `@ts-ignore` without reason) |
| Cost | Budget per PR (default $1); stop after 3 failed attempts |
| Speed | First attempt within 15 minutes of red CI |
| Privacy | Code processed in the user's CI; hosted service sees metadata only |

## Architecture

```
upgrade PR + red CI ─► detect bump ─► parse CI log ─► gather context ─► fix ladder ─► verify ─► commit + summary ─► recipe candidate
                                                     (changelog, notes,    (recipes → codemods → agent)
                                                      call sites)
```

Pure logic (`src/bump/`, `src/logs/`, `src/changelog/`, `src/recipes/`, `src/verify/`) is unit-tested offline; I/O runs on forge-core.

forge-core is the one runtime dependency: a Git dependency pinned to a release tag (`package.json`, with the offline build in `CLAUDE.md`), for its `Result` type now and its HTTP client, local runner and model layer in M1. `src/pipeline.ts` (`runPipeline`) runs detect → diagnostics → context → fix → verify → report over injected collectors and steps, and stops early with a reason for a PR that is not an upgrade or whose checks are not failing. `src/collect/logs.ts` (`collectFailingLogs`) lists the failed check runs on the head commit, downloads each GitHub Actions job log (the signed redirect is fetched without the token), keeps the last 2 MiB (a log over the HTTP client's response limit, 10 MB by default in forge-core's fetch client, is reported unavailable instead, since the client reads bodies whole), runs the tsc, Jest/Vitest and pytest parsers and de-duplicates diagnostics by file, line and code; checks not run by Actions are reported as "log unavailable". `src/collect/changes.ts` (`collectChanges`) finds each bumped package's github.com repository from npm or PyPI metadata, reads GitHub releases whose tags fall in `(from, to]` (`v1.2.3`, `1.2.3`, `name@1.2.3`) and falls back to `CHANGELOG.md` on the default branch (semver versions only, since the changelog extractor reads semver; a PyPI bump such as `1.9` to `2.0` gets release notes only), following GitHub API redirects for renamed repositories within the API origin; the text is untrusted, capped per package and tagged with its source URL.

Call sites of APIs named in errors are found lexically, not with a parser, so no runtime dependency is needed: `src/context/lex.ts` tokenises JS/TS and Python in linear time, dropping comments and keeping string, template and regular expression literals whole, and `src/context/imports.ts` reads the imports of the bumped packages and the local names they bind from those tokens. `src/context/callsites.ts` walks the repository through an injected read-only view (`list()`, `read(path)`) and reports uses of those names, their members (`ns.a`) and property accesses `.a` for identifiers named in diagnostics, reading the files named in diagnostics first (an absolute CI path matches the listed path it ends with; a named file is read even under an output or generated path such as `build/`, never under a dependency directory). `@types/node` matches Node's built-in modules (`node:fs`, `fs`), and package names starting with `.` or `/` are refused so they never match relative or absolute imports. Diagnostics carry names only in message text, so names come from quoted identifiers and phrases such as `x is not a function`. Files, text per file and results are capped, and snippets are one short line without control or bidi characters because they reach PR comments. Scopes and shadowing are not tracked.

The fix ladder (`src/fix/ladder.ts`, `runFixLadder`, or `createFixLadder` for the pipeline's `fix` step) tries matching `patch` and `codemod` recipes, then built-in codemods (the first built-in codemods are BF-016d; the model step is BF-016b). Each step gets a fresh scratch copy from a `Workspace`: `createCopyWorkspace` (`src/fix/workspace.ts`) copies the checkout, `.git` included, into a temporary directory, stages it as the baseline tree, and later diffs the copy against that tree with Git plumbing, with fsmonitor, hooks and path quoting turned off. Every Git command is pinned to the copy's own `.git` directory and work tree (`--git-dir`, `--work-tree`), so a checkout whose `.git` is a file (a `git worktree` or submodule) is refused rather than sharing the original's index, and `core.worktree` cannot point Git back at the checkout. A patch is applied with `git apply --index` in the copy, so it cannot edit an untracked ignored file (under `node_modules/`, say) where the diff would not show it; a codemod must likewise edit only files Git tracks or would add. The step's diff goes through the anti-cheat verifier, and only then are the check commands run in the copy through forge-core's local runner as argument arrays: by default `npm run build --if-present`, `npx --no-install tsc --noEmit` (so a missing TypeScript fails instead of installing the unrelated `tsc` package) and `npm test`, with 10 minutes and 2 MiB of output per command and `CI=true`. Checks stop at the first that fails, and their output is parsed with the CI log parsers. The first step whose checks all pass and leave no diagnostics wins. Every step that is tried and does not win (it does not apply, changes nothing, is refused by anti-cheat or fails a check) counts toward the limit of 3 failed attempts, and each attempt records its diagnostics before and after, checks, diff and anti-cheat verdict. The copy is deleted after each step. The checks run the PR's own code, as its CI does, so the runner must not pass tokens: forge-core's local runner inherits no variables unless told to (allow `PATH` and `HOME` so `npm` is found), and the ladder adds only `CI=true`. The checks can still read any file the job can, including a token that `actions/checkout` keeps in `.git/config` (copied into each scratch copy too), so the job that runs the ladder must check out with `persist-credentials: false` and hold no write token while the checks run. `dispose` makes read-only directories the checks left behind writable before deleting, and a copy that still cannot be removed does not lose the ladder's result.

## Recipe format

Recipes live in `recipes/<id>.json`, one per file. They are JSON rather than YAML so they load with `JSON.parse` and no runtime dependency; `src/recipes/recipe.ts` validates them and `src/recipes/match.ts` matches them.

```json
{
  "id": "next-14-to-15-async-request-apis",
  "title": "Next.js 15: await cookies(), headers() and draftMode()",
  "package": "next",
  "from": ">=14 <15",
  "to": ">=15 <16",
  "symptoms": [
    { "pattern": "does not exist on type 'Promise<ReadonlyRequestCookies>'", "code": "TS2339", "tool": "tsc" }
  ],
  "fix": { "kind": "instructions", "text": "Await cookies() …" },
  "evidence": ["https://github.com/<owner>/<repo>/pull/<n>"],
  "docs": ["https://nextjs.org/docs/app/building-your-application/upgrading/version-15"]
}
```

- `from` and `to` are npm ranges for the versions before and after the upgrade.
- A symptom `pattern` is literal text (at least 8 characters) found in a diagnostic message, compared with whitespace runs collapsed and case kept; `code` and `tool` (`tsc`, `jest`, `vitest`, `pytest`, `python`) narrow it. Patterns are not regular expressions, so a recipe can't make matching slow.
- `fix` is `{ "kind": "codemod" | "patch", "ref": "<relative path in the library>" }` or `{ "kind": "instructions", "text": "…" }` for the agent step.
- A `patch` ref is a unified diff applied with `git apply --index`. A `codemod` ref is a JSON file of literal, anchored edits, never code, so a contributed recipe cannot run anything (`src/recipes/codemod.ts` validates it):

  ```json
  { "edits": [{ "find": "from 'uuid/v4'", "replace": "from 'uuid'" }] }
  ```

  It has only `edits`: 1 to 20 edits, each with only `find` (the anchor, at least 8 characters besides spaces at the ends) and `replace` (may be empty), both up to 2,000 characters, without control or bidi characters, and different. Neither is a pattern, and `replace` is inserted as written. The ladder applies the edits in order to every file named by a diagnostic the recipe's symptoms matched (all of them, not only the evidence the matcher keeps per symptom; a GitHub runner checkout prefix such as `/home/runner/work/<repo>/<repo>/` is removed first), at most 50 files, a limit checked before any Git call (`src/fix/edits.ts`). Each `find` must occur exactly once in each file at that point (overlapping occurrences count); otherwise nothing is written and the step is refused. A file is refused, and nothing written, when its path is absolute, has a `..` segment, is under `.git`, leads outside the copy through a symbolic link, is not a regular file, is not UTF-8 text or is over 1 MiB, or is ignored by Git and not tracked (a diagnostic can name `node_modules/@types/...`, and an edit there would not be in the step's diff). A refused codemod recipe counts as a failed attempt.
- `evidence` holds PR links where the fix worked; `docs` holds migration guides. Both are https only and may be empty.
- `package` is the name exactly as in `package.json` (legacy mixed-case names like `JSONStream` included). No text field may hold control or bidi characters (recipes are public and contributed, and their text reaches PR comments and the agent step); `title` is one line.
- A recipe applies when the package matches, both versions are in range and any symptom matches. Matches rank by matched symptoms, then `code`/`tool` conditions, then upper-bounded ranges, then the longest matched pattern.
- Only npm packages for now; Python recipes (PEP 440 ranges) come with M2 Python support.

## Milestones

| Milestone | Target | Scope |
| --- | --- | --- |
| M0 Foundation | Jan 2027 (rotation) | Version parsing, manifest diffing, CI log parsers, changelog section extraction, recipe schema and matcher, anti-cheat verifier |
| M1 Fix loop | Mar 2027 | GitHub wiring, context gathering, fix ladder with agent, commit + summary |
| M2 Launch | 12 Apr 2027 | Python support, recipe site, 20 real fixes as case studies, launch |
| M3 After launch | Q2–Q3 2027 | More ecosystems, batch mode, weekly ecosystem report |

## Anti-cheat rules

A fix is refused before its checks run (`verifyFixDiff` in `src/verify/anticheat.ts`) when its diff:

- deletes a test file, or renames one out of the test paths;
- removes a test declaration (`it`/`test`/`describe`, Python `test_*` and `Test*`, Go `Test*`) that it does not add back under the same name;
- adds a skip, focus or excuse marker (`.skip`, `.only`, `.todo`, `.fails`/`.failing`, `xit`, node:test `skip`/`todo` options, `pytest.mark.skip`/`xfail`, `__test__ = False`, `t.Skip`, runner ignore settings);
- adds an `any` type in TypeScript, or an `@ts-ignore`/`@ts-expect-error` with no reason after it or `@ts-nocheck` in TypeScript or JavaScript (`checkJs` honours them);
- changes a binary file, or changes more lines than the budget (300 by default; lockfiles are not counted).

Lines a fix only moves, and markers already on a line it edits, are not findings.
