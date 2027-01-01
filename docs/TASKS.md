# BumpFix tasks

Status values: `todo`, `review (PR #n)`, `done (PR #n)`, `blocked: <reason>`. Sizes: S (under 150 lines changed), M (150–400). One task per PR. M0 tasks are pure logic with no I/O.

## M0 Foundation

### BF-001 Semver parsing and range checks
- Status: done (PR #1)
- Size: M
- Depends on: none
- Goal: `src/version/semver.ts`: parse versions (incl. prerelease and build), compare, classify a bump as `major|minor|patch|prerelease`, and test simple npm ranges (`^`, `~`, `>=`, `<`, `||`, `x`).
- Acceptance: table-driven tests with 40+ cases, including `0.x` caret semantics.

### BF-002 Detect version bumps in `package.json` diffs
- Status: done (PR #2)
- Size: S
- Depends on: BF-001
- Goal: `src/bump/npm.ts` compares old and new `package.json` objects and returns `{name, from, to, kind, section}` for dependencies, devDependencies, peerDependencies and optionalDependencies.
- Acceptance: tests for added, removed and changed packages and range-only changes.

### BF-003 Detect bumps in Python manifests
- Status: done (PR #3)
- Size: M
- Depends on: BF-001
- Goal: `src/bump/python.ts` parses `requirements*.txt` lines (`==`, `>=`, `~=`, extras, markers, comments) and the `[project.dependencies]` array of `pyproject.toml` (minimal TOML subset) and diffs them.
- Acceptance: table-driven tests incl. extras and environment markers.

### BF-004 Recognise upgrade PRs
- Status: done (PR #4)
- Size: S
- Depends on: BF-002
- Goal: `src/bump/detect.ts` decides whether a PR is an upgrade PR from author login (renovate[bot], dependabot[bot]), title patterns ("Bump x from a to b", "Update dependency x to v2") and changed files (manifests and lockfiles only).
- Acceptance: tests for each signal and for mixed PRs (not an upgrade).

### BF-005 TypeScript compiler error parser
- Status: done (PR #5)
- Size: S
- Depends on: none
- Goal: `src/logs/tsc.ts` extracts diagnostics `{file, line, col, code, message, tool:'tsc'}` from `tsc` output, including multi-line messages and GitHub Actions log prefixes (timestamps, `##[error]`).
- Acceptance: tests on realistic log snippets written for the tests.

### BF-006 Jest and Vitest failure parser
- Status: done (PR #7)
- Size: M
- Depends on: BF-005
- Goal: `src/logs/jest.ts` extracts failing test names, files, assertion messages and the first stack frame inside the repo.
- Acceptance: tests for Jest and Vitest output formats, including snapshot failures.

### BF-007 pytest and Python import error parser
- Status: done (PR #8)
- Size: M
- Depends on: BF-005
- Goal: `src/logs/pytest.ts` extracts failures and errors (`ImportError`, `ModuleNotFoundError`, `AttributeError`, `TypeError`) with file and line from short and long tracebacks.
- Acceptance: tests for each error kind.

### BF-008 Changelog section extraction between versions
- Status: done (PR #9)
- Size: M
- Depends on: BF-001
- Goal: `src/changelog/extract.ts` takes a CHANGELOG.md text and returns sections for versions in `(from, to]`, recognising common heading styles (`## 2.0.0`, `## [2.0.0] - date`, `# v2.0.0`), and flags "breaking" items.
- Acceptance: tests for each heading style and for missing versions.

### BF-009 Recipe schema and matcher
- Status: done (PR #10)
- Size: M
- Depends on: BF-001, BF-005
- Goal: `src/recipes/` defines the recipe format (see PLAN.md), validates it, and matches recipes to a bump plus diagnostics by package, version ranges and symptom patterns, ranked by specificity.
- Acceptance: tests with 5 sample recipes in `recipes/` and matching/non-matching diagnostics.

### BF-010 Anti-cheat verifier
- Status: done (PR #11)
- Size: M
- Depends on: none
- Goal: `src/verify/anticheat.ts` inspects a unified diff and rejects fixes that delete tests, add skips, add `any` casts or `@ts-ignore`/`@ts-expect-error` without a reason comment, or exceed a changed-lines budget.
- Acceptance: tests for each rule with small diffs.

### BF-011 Fix summary renderer
- Status: done (PR #14)
- Size: S
- Depends on: BF-009, BF-010
- Goal: `src/report.ts` renders the commit message body and PR comment: bump table, diagnostics before/after, applied recipes or steps, checks run.
- Acceptance: snapshot tests.

## M1 Fix loop (target Mar 2027)

Tasks that need forge-core list it as an external dependency. BumpFix runs in the user's own CI (PLAN: privacy), so the entry point is a GitHub Action and code runs with forge-core's local runner inside that job.

### BF-012 Depend on forge-core; pipeline skeleton
- Status: done (PR #15)
- Size: M
- Depends on: BF-004, BF-005; external: forge-core v0.2.0 tag
- Goal: add forge-core as a Git dependency pinned to a release tag, with the offline setup in `CLAUDE.md` building that tag into `node_modules` (as proof does) and a test that keeps the tag in `package.json` and `CLAUDE.md` equal. `src/pipeline.ts` takes collectors (upgrade PR, failing logs, change context) and steps (fix ladder, verify, report) as interfaces and runs detect → diagnostics → context → fix → verify → report, returning forge-core `Result`s. A PR that is not an upgrade, or whose checks are green, stops early with a reason.
- Acceptance: pipeline tests with fakes for a red upgrade PR (report produced), a non-upgrade PR and a green upgrade PR (both skipped with a reason); `npm install && npm run check` green in CI with the dependency.

### BF-013 Fetch failing CI logs and map them to diagnostics
- Status: done (PR #16)
- Size: M
- Depends on: BF-006, BF-007, BF-012
- Goal: `src/collect/logs.ts` lists the failed check runs on the PR's head SHA, finds the Actions jobs behind them and downloads each job log (`GET .../actions/jobs/{id}/logs`, a redirect to a signed URL on another origin, fetched without the GitHub token). Logs are capped (keep the last 2 MiB), passed to every parser (tsc, Jest/Vitest, pytest), and the diagnostics de-duplicated by file, line and code. Checks not run by Actions are reported as "log unavailable", never guessed. Requests go through a small read-only reader on forge-core's HTTP client.
- Acceptance: tests against forge-core's fake HTTP client for one failed job, several jobs with overlapping diagnostics, an oversized log (tail kept), a non-Actions check and the redirect fetched without `authorization`.

### BF-014 Release notes and changelogs between versions
- Status: done (PR #17)
- Size: M
- Depends on: BF-008, BF-012
- Goal: `src/collect/changes.ts` finds each bumped package's source repository from registry metadata (npm `repository.url`, PyPI `project_urls`), accepted only when it normalises to a `github.com/<owner>/<repo>` URL, then reads GitHub releases whose tags fall in `(from, to]` (`v1.2.3`, `1.2.3` and monorepo `name@1.2.3` forms), falling back to `CHANGELOG.md` on the default branch through BF-008. All text is untrusted, size-capped per package, and marked with its source URL.
- Acceptance: tests with fake registry and GitHub responses for npm and PyPI packages, a monorepo tag scheme, no releases (changelog used), a non-GitHub repository (skipped with a reason) and an oversized release body.

### BF-015 Call-site finder for APIs named in diagnostics
- Status: done (PR #12)
- Size: M
- Depends on: BF-005, BF-006, BF-007
- Goal: the lexical layer of the finder. The call-site search built on it was split off as BF-015b, because the whole is well over 400 lines. `src/context/lex.ts` splits JS/TS and Python source into tokens in linear time, dropping comments and keeping strings, template and regular expression literals whole so their text never reads as code. `src/context/imports.ts` reads from those tokens where watched packages are imported (through an injected package matcher, so subpaths like `pkg/sub`, `@scope/pkg/x` and `pkg.sub` count) and which local names they bind: ES imports (named, default, namespace, renamed, type-only, side-effect), `export … from`, `require` (plain, destructured, `.member`), TypeScript `import x = require()`, dynamic `import()`, Python `import x.y [as z]` and `from x import a as b` (parenthesised and star; relative imports skipped). Declaration tokens are marked so they are not later read as uses.
- Acceptance: tests for named, default, namespace and renamed imports, the require, dynamic and `export … from` forms, Python `import x.y as z` and `from x import a as b`, imports and identifiers only in comments or strings (not read), and large or pathological input staying linear.

### BF-015b Call sites from diagnostics over a repository view
- Status: done (PR #18)
- Size: M
- Depends on: BF-015
- Goal: `src/context/callsites.ts` takes diagnostics, the bumped package names and a read-only view of the repository (`list()` and `read(path)`, injected, possibly async) and returns where the packages are imported in JS/TS and Python files (through BF-015) and the call sites (file, line, short snippet) of identifiers named in the diagnostics: uses of imported names including renamed ones (a use of `b` from `import { a as b }` or `from x import a as b` refers to `a`), namespace and module members (`ns.a`, `z.a`) and property accesses `.a` in files that import the package. Diagnostics name identifiers only in message text, so names come from quoted identifiers and phrases such as `x is not a function`. Skips `node_modules`, vendored and generated paths, reads files named in diagnostics first, caps files read, text scanned per file and results, and reports unreadable, truncated and unread counts instead of throwing. Snippets are one short line without control or bidi characters, since they reach PR comments.
- Acceptance: tests on small fixture trees for named, default, namespace and renamed imports, Python `import x.y as z`, an identifier only in a comment (not a call site), the caps and a failing `read`.

### BF-016 Fix ladder: recipes and codemods with a verification loop
- Status: done (PR #20)
- Size: M
- Depends on: BF-009, BF-010, BF-012
- Split: this part is the ladder, `patch` recipes and the scratch-copy workspace; the `Codemod` interface is in place, and `codemod` recipes are BF-016c and the first built-in codemods BF-016d.
- Goal: `src/fix/ladder.ts` tries fixes in order: matching recipes (BF-009) of kind `patch` or `codemod`, then built-in codemods, each applied to a scratch copy, checked by the anti-cheat verifier (BF-010), then verified by running the repo's build, type-check and test commands (from config, defaulting to `npm run build --if-present`, `npx tsc --noEmit`, `npm test`) through forge-core's local runner with timeouts and output caps. The first step whose verification passes wins; each attempt is recorded with its diagnostics before and after. Stops after 3 failed attempts.
- Acceptance: tests with a fake runner and fake recipes for a recipe that fixes the build, a recipe rejected by anti-cheat, a fix that leaves new diagnostics (next step tried), all steps failing and the attempt cap.

### BF-016c Codemod recipes in the fix ladder
- Status: review (PR #21)
- Size: M
- Depends on: BF-016
- Goal: define what a `codemod` recipe's `ref` points to (a declarative JSON file of literal, anchored edits, never code the ladder runs, so contributed recipes cannot execute anything) in PLAN.md's recipe format, validate it in `src/recipes/`, and apply it in the ladder in place of today's "codemod recipes are not supported yet" refusal. Edits go only to files named by the diagnostics the recipe matched, and a file Git ignores and does not track (a diagnostic can name `node_modules/@types/...`) is refused, since that edit would not be in the step's diff. Split on 1 Jan 2027: the built-in codemods moved to BF-016d.
- Acceptance: tests for a codemod recipe that applies, one whose anchor matches twice or not at all (refused, no edit), a path outside the repository (refused), and an ignored, untracked file (refused).

### BF-016d First built-in codemods
- Status: todo
- Size: M
- Depends on: BF-016c
- Goal: add the first built-in codemods as `Codemod`s in `src/fix/codemods/`: rewrite deep imports named in `Cannot find module '<pkg>/<path>'` diagnostics to the package root when the changelog context names the export (uuid 8), and rename removed Jest matcher aliases (`toBeCalled` → `toHaveBeenCalled` and the rest of the Jest 30 list) in files named in diagnostics. `CodemodInput` gains what they need (the runner and the changelog context). Each edits only files named in diagnostics and checks every file with BF-016c's `checkEditTarget`, so a file Git ignores and does not track is refused.
- Acceptance: tests for each built-in codemod on small fixture files, including a file it must leave alone, and an ignored file named by a diagnostic (refused).

### BF-016b Agent step in the fix ladder
- Status: todo
- Size: M
- Depends on: BF-013, BF-014, BF-015b, BF-016; external: a forge-core release with FC-024 (structured JSON output)
- Goal: the ladder's last step asks a model, through forge-core's budget ledger (default $1 per PR) and injection guard, for a patch limited to files named in the diagnostics. The prompt holds the diagnostics, changelog sections and call sites, all wrapped as untrusted data. The answer is JSON `{ edits: [{ path, find, replace }], explanation }`, validated; an edit outside the allowed files, a `find` that does not match exactly once, or a patch that fails anti-cheat is refused without retrying the same edit. Verified like the other steps.
- Acceptance: tests with forge-core's fake provider for a valid fix, an edit outside the allowed files, an ambiguous `find`, an anti-cheat rejection, the budget refused before a call and invalid JSON.

### BF-017 Commit and comment on the upgrade PR
- Status: todo
- Size: M
- Depends on: BF-011, BF-016
- Goal: `src/act/commit.ts` writes a verified fix as one commit on the upgrade PR's own branch through the Git Data API (blobs, tree, commit, then a non-forced ref update that fails if the branch moved), with the BF-011 message, and upserts one sticky PR comment with the summary. It refuses a branch from a fork, the default branch or a protected branch, and never merges.
- Acceptance: tests with forge-core's fake HTTP client for a commit and comment, a branch that moved (no write, reported), a fork PR, the default branch refused, and a second run updating the same comment.

### BF-018 Recipe candidate capture
- Status: todo
- Size: S
- Depends on: BF-009, BF-016
- Goal: `src/recipes/capture.ts` turns a verified fix into a candidate recipe in the PLAN.md format: package, `from`/`to` ranges widened to the major versions involved, symptom patterns from diagnostic messages with file paths, line numbers and local identifiers generalised, and the fix as a patch reference. The candidate is shown in the PR comment and written to `recipes/candidates/`; it is never published without review.
- Acceptance: tests for a TypeScript and a pytest fix, a message with paths and quoted identifiers generalised, and a candidate that validates against the BF-009 schema.

### BF-019 GitHub Action entry
- Status: todo
- Size: M
- Depends on: BF-013, BF-017
- Goal: `action.yml` and `src/action/main.ts` run the pipeline in the user's workflow on `workflow_run` (completed, failure) or `pull_request`, reading the event payload and `GITHUB_TOKEN` from the environment. It only acts when the PR's branch belongs to the same repository, logs no token or log text, and exits 0 with a summary when there is nothing to fix. The workflow example checks out with `persist-credentials: false`, because the ladder's checks run the PR's code and can read `.git/config`. `docs/` gets a workflow example with the least permissions it needs (`contents: write`, `pull-requests: write`, `actions: read`, `checks: read`).
- Acceptance: tests that run the entry with fake event payloads for a red upgrade PR, a fork PR (skipped), a non-upgrade PR and a missing token.

## M2 Launch (target 12 Apr 2027)

PLAN's M2 scope: Python support, the recipe site, 20 real fixes as case studies, and the launch. The real fixes need real upgrade PRs, so the tasks here build what records and shows them; finding and running the fixes stays with the owner.

### BF-020 PEP 440 specifiers and Python recipes
- Status: todo
- Size: M
- Depends on: BF-003, BF-009
- Goal: `src/version/pep440.ts` gains `parseSpecifier(text)` and `satisfiesPep440(version, specifier)` for PEP 440 specifier sets (`>=1.4,<2`, `~=2.1`, `==1.*`, `!=1.5.0`, `===`, with pre-releases excluded unless the specifier names one, as PEP 440 says). Recipes get an optional `ecosystem` (`npm` by default, or `python`); a Python recipe's `from` and `to` are specifier sets and its `package` is a PyPI name compared after PEP 503 normalisation (`Foo_Bar` matches `foo-bar`). `matchRecipes` uses the ranges of the recipe's own ecosystem and never matches a Python bump to an npm recipe or the reverse. PLAN's recipe format section is updated, and one Python recipe for a documented breaking change is added to `recipes/`, with the migration guide in `docs` and `evidence` left empty until a real fix exists.
- Acceptance: table tests for each operator, wildcard and compatible-release edge cases (`~=2.1` vs `2.2`, `~=2.1.0` vs `2.2`), pre-releases, invalid specifiers refused with a message that does not quote more than a capped part of the input, PEP 503 name matching, and an npm and a Python recipe for the same name that only match their own ecosystem.

### BF-021 mypy and ESLint log parsers
- Status: todo
- Size: M
- Depends on: BF-005
- Goal: PLAN's functional requirement 3 lists mypy and ESLint, which M0 did not cover. `src/logs/mypy.ts` reads `path:line[:col]: error: message  [code]` lines (notes attached to the error above them, `Found N errors` summaries ignored) and `src/logs/eslint.ts` reads the default `stylish` output (a file line, then `line:col  error|warning  message  rule`) and the `unix` formatter. Both produce the same diagnostic shape as the tsc parser (file relative to the repository root through `repoPath`, line, column, code, message), with Actions timestamps and colour codes removed by `cleanLogLine`, the same length and count caps, and no regular expression that can backtrack on long lines. `mypy` and `eslint` become recipe symptom tools, and `collectFailingLogs` (BF-013) runs both parsers.
- Acceptance: fixtures in `test/fixtures/mypy/` and `test/fixtures/eslint/` recorded from each tool's documented output, with tests for errors with and without columns and codes, notes, warnings (kept with their severity, not counted as failures), absolute CI paths, a 1 MB line and a log over the cap.

### BF-022 Recipe site generator
- Status: todo
- Size: M
- Depends on: BF-009, BF-020
- Goal: `src/site/build.ts` and `npm run site` turn `recipes/*.json` into a static site in `site/` (not committed): an index grouped by package, one page per recipe (title, package, ecosystem, version ranges, symptoms, the fix and its evidence and docs links) and a `recipes.json` with every published recipe for tools. Pages are plain HTML and CSS with no scripts and no third-party requests; every recipe field is escaped, links are kept only when they are `https`, and file names come from recipe ids only after they pass the BF-009 id check. Recipes in `recipes/candidates/` are never published. Publishing the site (for example GitHub Pages) stays with the owner.
- Acceptance: tests build the site from fixture recipes and check the page list, escaping of a recipe with HTML, `javascript:` and bidi text in its fields, that no page contains `<script` or an `http:` link, and that a candidate recipe is left out.

### BF-023 Case-study records for real fixes
- Status: todo
- Size: S
- Depends on: BF-011, BF-020
- Goal: the launch bar is 20 real upgrade PRs fixed. `case-studies/<id>.json` records one: the upgrade PR URL, ecosystem, package and versions, the failing diagnostics (counts by tool), the ladder step that fixed it (recipe id, codemod or agent), the checks that passed, the fix commit URL, cost and wall time, and the date. `src/case-studies/validate.ts` checks the format (https github.com URLs only, versions that parse in their ecosystem, a recipe id that exists), and a test validates every committed record. `npm run case-studies` prints the count towards the 20 and a table by package, which the README's launch section and the recipe site (BF-022) show. No records are invented: the folder starts with only a fixture under `test/fixtures/`.
- Acceptance: tests for a valid record, each refused field, a recipe id that does not exist, and the summary table on fixture records.

## Documentation (owner request, 25 Dec 2026)

These two tasks belong to no milestone and do not hold up a release. The docs describe the code on `main` when the PR opens. Anything that is not built yet is labelled **Planned** with its task id, and is never shown as working. Commands and code samples in the docs must run against today's code. A chart may only show numbers that a command in this repository printed, with that command, the commit and the date under the chart; with no measured data, there is no chart.

### BF-D1 Onboarding docs
- Status: todo
- Size: M
- Depends on: none
- Goal: a README "Quick start" that runs today's library on sample input: parse a failing `tsc` log with `parseTscLog`, find the bump in a `package.json` diff with `diffPackageJsonText`, match a recipe from `recipes/` with `matchRecipes`, and check a fix diff with `verifyFixDiff`. New pages in `docs/`, linked from the README:
  - `getting-started.md`: Node 22.18+, running from source, and what each module does.
  - `configuration.md`: the recipe format and anti-cheat defaults such as the 300-line diff budget, from PLAN.md.
  - `troubleshooting.md`: log lines that are not recognised, a recipe that fails validation, and anti-cheat refusals with their reasons.
  - `architecture.md`: Mermaid diagrams of the modules and of the fix ladder (detect bump → parse CI log → gather context → recipes → codemods → agent → verify → commit).
  Fetching CI logs, changelogs, the fix loop, commits and the Action (BF-012 to BF-019) are labelled Planned.
- Acceptance: a test checks every relative link and anchor in `README.md` and `docs/`. Each Mermaid block uses `flowchart`, `sequenceDiagram`, `classDiagram` or `stateDiagram-v2`, and the PR says it rendered with `mmdc`. Every code sample is a file (for example `examples/*.ts` with fixtures in `test/fixtures/`) run by a test.

### BF-D2 Use-case guide
- Status: todo
- Size: M
- Depends on: none
- Goal: `docs/use-cases.md`, linked from the README:
  - **Individual developer:** a Renovate or Dependabot major bump that turns CI red; today they can classify the bump, parse the failure and look up a matching recipe.
  - **Enterprise team:** many repositories with long-open upgrade PRs; they use the anti-cheat verifier as a gate on human or agent fixes and add recipes to a shared library.
  Each scenario has an example that runs today, rollout steps, and the permissions BF-019 plans (`contents: write`, `pull-requests: write`, `actions: read`, `checks: read`), clearly labelled Planned. Security notes cover that BumpFix never merges and that recipes are untrusted contributed text. Charts follow the section rule above (for example recipe counts per package from `recipes/`).
- Acceptance: the examples are files run by a test. Every Planned item names its task id. Links are checked as in BF-D1.
