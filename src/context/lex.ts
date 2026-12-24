/**
 * What a token is. Comments and whitespace produce none. A `string` is a string literal (or a
 * template literal piece); an `end` is a Python logical line end or `;`.
 */
export type TokenKind = 'name' | 'string' | 'number' | 'punct' | 'end';

/** One token. `start` is the UTF-16 offset in the text; `line` and `col` count from 1. */
export interface Token {
  readonly kind: TokenKind;
  /**
   * The name, number or punctuation as written; for a string, its raw content without the
   * quotes, or `''` when longer than {@link MAX_STRING_TOKEN_TEXT} or a template with `${}`.
   */
  readonly text: string;
  readonly start: number;
  readonly line: number;
  readonly col: number;
}

/** Longest string content kept in a token; module specifiers are far shorter. */
export const MAX_STRING_TOKEN_TEXT = 512;

const JS_NAME = /[\p{ID_Start}$_][\p{ID_Continue}$]*/uy;
const PY_NAME = /[\p{ID_Start}_][\p{ID_Continue}]*/uy;
const NUMBER = /\.?\d[\w.]*/y;
const SPACE = /\s/;
const PY_STRING_PREFIX = /^(?:[rubft]|br|rb|fr|rf|tr|rt)$/i;
// After these a `/` starts a regular expression rather than a division.
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);

/** Walks a text, keeping line and column and collecting tokens. */
class Cursor {
  i = 0;
  line = 1;
  lineStart = 0;
  readonly tokens: Token[] = [];
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  /** Moves to `end`, counting the line breaks passed. */
  advanceTo(end: number): void {
    const stop = Math.min(end, this.text.length);
    for (; this.i < stop; this.i++) {
      if (this.text.charCodeAt(this.i) === 10) {
        this.line += 1;
        this.lineStart = this.i + 1;
      }
    }
  }

  /** Adds a token starting at the cursor, then moves past it to `end`. */
  push(kind: TokenKind, text: string, end: number): void {
    this.tokens.push({ kind, text, start: this.i, line: this.line, col: this.i - this.lineStart + 1 });
    this.advanceTo(end);
  }

  /** Moves past a `//`- or `#`-style comment, stopping before the line break. */
  skipLine(): void {
    const end = this.text.indexOf('\n', this.i);
    this.advanceTo(end < 0 ? this.text.length : end);
  }
}

const stringText = (text: string, from: number, to: number): string =>
  to - from > MAX_STRING_TOKEN_TEXT ? '' : text.slice(from, to);

/**
 * Index after a quoted string opened at `open`; an unterminated one ends before the line break.
 * A `\\` escapes the next character, or a whole CRLF in a line continuation.
 */
function quotedEnd(text: string, open: number, quote: string): number {
  for (let j = open + 1; j < text.length; j++) {
    const ch = text[j];
    if (ch === '\\') j += text.startsWith('\r\n', j + 1) ? 2 : 1;
    else if (ch === quote) return j + 1;
    else if (ch === '\n') return j;
  }
  return text.length;
}

/** Scans a template literal piece from `from`: to its closing backtick or its next `${`. */
function templateEnd(text: string, from: number): { end: number; substitution: boolean } {
  for (let j = from; j < text.length; j++) {
    const ch = text[j];
    if (ch === '\\') j += 1;
    else if (ch === '`') return { end: j + 1, substitution: false };
    else if (ch === '$' && text[j + 1] === '{') return { end: j + 2, substitution: true };
  }
  return { end: text.length, substitution: false };
}

/** Index after a regular expression literal opened at `open`, or -1 when none closes on the line. */
function regexEnd(text: string, open: number): number {
  let inClass = false;
  for (let j = open + 1; j < text.length; j++) {
    const ch = text[j];
    if (ch === '\\') j += 1;
    else if (ch === '\n' || ch === '\r') return -1;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      let k = j + 1;
      while (k < text.length && /[a-z]/i.test(text[k]!)) k += 1;
      return k;
    }
  }
  return -1;
}

/** True when a `/` after `prev` starts a regular expression; `opened` is the last template piece that ended in `${`. */
function regexAllowed(prev: Token | undefined, opened: Token | undefined): boolean {
  if (!prev || prev === opened) return true;
  if (prev.kind === 'punct') return prev.text !== ')' && prev.text !== ']' && prev.text !== '}';
  return prev.kind === 'name' && REGEX_KEYWORDS.has(prev.text);
}

/**
 * Lexes a template piece at the cursor (`from` is just after the backtick or `}`). Returns the
 * piece's token when it ends in `${`, so an expression (which may start with a regex) follows.
 */
function lexTemplate(c: Cursor, from: number, stack: string[], whole: boolean): Token | undefined {
  const { end, substitution } = templateEnd(c.text, from);
  const text = whole && !substitution ? stringText(c.text, from, end - 1) : '';
  c.push('string', text, end);
  if (!substitution) return undefined;
  stack.push('${');
  return c.tokens.at(-1);
}

/**
 * Splits JavaScript or TypeScript source into tokens, dropping comments and keeping string,
 * template and regular expression literals whole, so text inside them never reads as code.
 * Template `${}` expressions are lexed as code. A `/` is a regular expression after an
 * operator, an opening bracket, a `${` or a keyword such as `return`; an unterminated string ends at
 * its line. Linear in the text length.
 */
export function lexJs(text: string): Token[] {
  const c = new Cursor(text);
  const stack: string[] = [];
  let noRegexBefore = -1;
  let opened: Token | undefined;
  if (text.startsWith('#!')) c.skipLine();
  while (c.i < text.length) {
    const ch = text[c.i]!;
    const next = text[c.i + 1];
    if (ch === '\n' || SPACE.test(ch)) c.advanceTo(c.i + 1);
    else if (ch === '/' && next === '/') c.skipLine();
    else if (ch === '/' && next === '*') {
      const close = text.indexOf('*/', c.i + 2);
      c.advanceTo(close < 0 ? text.length : close + 2);
    } else if (ch === '"' || ch === "'") {
      const end = quotedEnd(text, c.i, ch);
      const closed = end - 1 > c.i && text[end - 1] === ch;
      c.push('string', stringText(text, c.i + 1, closed ? end - 1 : end), end);
    } else if (ch === '`') opened = lexTemplate(c, c.i + 1, stack, true) ?? opened;
    else if (ch === '}' && stack.at(-1) === '${') {
      stack.pop();
      opened = lexTemplate(c, c.i + 1, stack, false) ?? opened;
    } else if (ch === '/' && c.i > noRegexBefore && regexAllowed(c.tokens.at(-1), opened)) {
      const end = regexEnd(text, c.i);
      if (end < 0) {
        // No regex closes on this line, so no later `/` on it starts one either: keeps lexing linear.
        const lineEnd = text.indexOf('\n', c.i);
        noRegexBefore = lineEnd < 0 ? text.length : lineEnd;
        c.push('punct', '/', c.i + 1);
      } else c.push('string', '', end);
    } else lexWord(c, JS_NAME, stack);
  }
  return c.tokens;
}

/**
 * Lexes a name, number or punctuation at the cursor. `stack` is the JS brace stack, which
 * also turns on the JS-only `...` and `?.` tokens; Python passes `null`.
 */
function lexWord(c: Cursor, name: RegExp, stack: string[] | null): void {
  name.lastIndex = c.i;
  const word = name.exec(c.text);
  if (word) return c.push('name', word[0], c.i + word[0].length);
  NUMBER.lastIndex = c.i;
  const number = NUMBER.exec(c.text);
  if (number) return c.push('number', number[0], c.i + number[0].length);
  const ch = c.text[c.i]!;
  if (stack && c.text.startsWith('...', c.i)) return c.push('punct', '...', c.i + 3);
  if (stack && ch === '?' && c.text[c.i + 1] === '.' && !/\d/.test(c.text[c.i + 2] ?? '')) return c.push('punct', '?.', c.i + 2);
  if (stack && ch === '{') stack.push('{');
  else if (stack && ch === '}') stack.pop();
  c.push('punct', ch, c.i + 1);
}

/** Index after a Python string whose quote is at `open`, single, triple or unterminated. */
function pythonStringEnd(text: string, open: number): number {
  const quote = text[open]!;
  const triple = quote.repeat(3);
  if (!text.startsWith(triple, open)) return quotedEnd(text, open, quote);
  for (let j = open + 3; j < text.length; j++) {
    if (text[j] === '\\') j += 1;
    else if (text.startsWith(triple, j)) return j + 3;
  }
  return text.length;
}

/**
 * Splits Python source into tokens, dropping comments and keeping strings whole (prefixed,
 * raw, byte, f-strings and triple-quoted; f-string expressions are not lexed). Line breaks
 * outside brackets and not after a `\` continuation become `end` tokens, as does `;`.
 * Linear in the text length.
 */
export function lexPython(text: string): Token[] {
  const c = new Cursor(text);
  let depth = 0;
  const end = (): void => {
    const last = c.tokens.at(-1);
    if (last && last.kind !== 'end') c.push('end', '', c.i);
  };
  while (c.i < text.length) {
    const ch = text[c.i]!;
    if (ch === '\n') {
      if (depth === 0) end();
      c.advanceTo(c.i + 1);
    } else if (ch === '\\' && /^\r?\n/.test(text.slice(c.i + 1, c.i + 3))) c.advanceTo(c.i + (text[c.i + 1] === '\r' ? 3 : 2));
    else if (SPACE.test(ch)) c.advanceTo(c.i + 1);
    else if (ch === '#') c.skipLine();
    else if (ch === '"' || ch === "'") lexPythonString(c, c.i);
    else if (ch === ';') {
      end();
      c.advanceTo(c.i + 1);
    } else {
      PY_NAME.lastIndex = c.i;
      const word = PY_NAME.exec(text)?.[0];
      const quote = word === undefined ? undefined : text[c.i + word.length];
      if (word !== undefined && (quote === '"' || quote === "'") && PY_STRING_PREFIX.test(word)) {
        lexPythonString(c, c.i + word.length);
        continue;
      }
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
      lexWord(c, PY_NAME, null);
    }
  }
  return c.tokens;
}

function lexPythonString(c: Cursor, open: number): void {
  const stop = pythonStringEnd(c.text, open);
  const width = c.text.startsWith(c.text[open]!.repeat(3), open) ? 3 : 1;
  const closed = stop - open >= 2 * width && c.text[stop - 1] === c.text[open];
  c.push('string', stringText(c.text, open + width, closed ? stop - width : stop), stop);
}
