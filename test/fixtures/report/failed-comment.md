<!-- bumpfix:summary -->
## BumpFix: upgrade not fixed

| Package | From | To | Change |
| --- | --- | --- | --- |
| `jest` | `^29.7.0` | `^30.0.0` | `major` |
| `@types/jest` | `^29.5.0` | `(none)` | `removed` |

### Diagnostics

| Tool | Before | After |
| --- | ---: | ---: |
| `jest` | 1 | 1 |

<details><summary>Before the fix (1)</summary>

- `src/a.test.ts:3` `jest TypeError` `expect(...).toBeCalled is not a function`

</details>

<details><summary>Still failing (1)</summary>

- `src/a.test.ts:3` `jest TypeError` `expect(...).toBeCalled is not a function`

</details>

### Steps

1. recipe `jest-29-to-30-removed-matcher-aliases`: **failed**
2. agent `agent` `skipped a test`: **refused**

### Checks

| Check | Command | Result |
| --- | --- | --- |
| `test` | `npm test` | **failed** |

### Refused by anti-cheat

- `test-skipped` `src/a.test.ts:1` `the fix skips, focuses or excuses tests (todo or expected to fail)`

BumpFix never merges. Review the commit before merging.
