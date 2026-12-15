/** Longest line read from a CI log; anything after this many UTF-16 units is dropped. */
export const MAX_LOG_LINE_LENGTH = 64 * 1024;

// Every pattern is anchored or a single character class, so cleaning is linear in the line length.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z ?/;
const ACTIONS_COMMAND = /^##\[[a-z]{1,16}\]/;
const ANSI = /\x1b\[[0-9;?]{0,32}[ -/]{0,4}[@-~]/g;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Cleans one line of CI output for parsing: cuts it at {@link MAX_LOG_LINE_LENGTH}, removes
 * ANSI colour codes and control or format characters (tabs are kept, so a trailing `\r` goes),
 * then a GitHub Actions timestamp and a `##[error]`-style command prefix, and trailing spaces.
 * Leading indentation is kept, since parsers read structure from it.
 */
export function cleanLogLine(raw: string): string {
  let line = raw.length > MAX_LOG_LINE_LENGTH ? raw.slice(0, MAX_LOG_LINE_LENGTH) : raw;
  line = line.replace(ANSI, '').replace(CONTROL, (c) => (c === '\t' ? '\t' : ''));
  return line.replace(TIMESTAMP, '').replace(ACTIONS_COMMAND, '').trimEnd();
}
