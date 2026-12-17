/** Longest path kept from a log; longer paths are treated as no path. */
export const MAX_LOG_PATH_LENGTH = 4096;

// Checkout directories of GitHub-hosted runners: Linux, macOS, container jobs and Windows.
const CHECKOUT = [
  /^\/home\/runner\/work\/[^/]+\/[^/]+\//,
  /^\/Users\/runner\/work\/[^/]+\/[^/]+\//,
  /^\/__w\/[^/]+\/[^/]+\//,
  /^[A-Za-z]:\\a\\[^\\]+\\[^\\]+\\/,
];

/**
 * Turns a `rootDir` option into a prefix ending in a separator, or `null` when it is missing
 * or too short to be a directory.
 */
export function rootPrefix(rootDir: string | undefined): string | null {
  if (typeof rootDir !== 'string' || rootDir.length < 2) return null;
  return /[/\\]$/.test(rootDir) ? rootDir : `${rootDir}${rootDir.includes('\\') ? '\\' : '/'}`;
}

/**
 * Makes a path from a log repo-relative where it can: removes a `file://` scheme, the given
 * root prefix and a GitHub runner checkout directory. Returns `null` for an empty path or
 * one longer than {@link MAX_LOG_PATH_LENGTH}.
 */
export function repoPath(raw: string, root: string | null): string | null {
  let path = raw.trim();
  if (path.startsWith('file:///')) path = /^file:\/\/\/[A-Za-z]:/.test(path) ? path.slice(8) : path.slice(7);
  else if (path.startsWith('file://')) path = path.slice(7);
  if (root && path.startsWith(root)) path = path.slice(root.length);
  for (const prefix of CHECKOUT) {
    const m = prefix.exec(path);
    if (m) {
      path = path.slice(m[0].length);
      break;
    }
  }
  return path.length === 0 || path.length > MAX_LOG_PATH_LENGTH ? null : path;
}
