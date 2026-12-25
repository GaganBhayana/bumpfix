<!-- bumpfix:summary -->
## BumpFix: upgrade fixed

| Package | From | To | Change |
| --- | --- | --- | --- |
| `next` | `14.2.3` | `15.0.0` | `major` |

### Diagnostics

| Tool | Before | After |
| --- | ---: | ---: |
| `tsc` | 2 | 0 |

<details><summary>Before the fix (2)</summary>

- `app/page.tsx:4` `tsc TS2339` `Property 'get' does not exist on type 'Promise<ReadonlyRequestCookies>'.`
- `app/layout.tsx:9` `tsc TS2339` `Property 'get' does not exist on type 'Promise<ReadonlyHeaders>'.`

</details>

### Steps

1. recipe `next-14-to-15-async-request-apis` `Next.js 15: await cookies(), headers() and draftMode()`: **applied**

### Checks

| Check | Command | Result |
| --- | --- | --- |
| `build` | `npm run build --if-present` | passed |
| `typecheck` | `npx tsc --noEmit` | passed |
| `test` | `npm test` | passed |

BumpFix never merges. Review the commit before merging.
