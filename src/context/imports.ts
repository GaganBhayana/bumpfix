import type { Token } from './lex.ts';

/** How a module was referenced. */
export type ImportKind = 'import' | 'require' | 'dynamic-import' | 'export-from' | 'python-import' | 'python-from';

/** A local name bound to something a package exports. */
export interface ImportBinding {
  readonly local: string;
  /**
   * The exported name; `*` for a whole module (`import * as ns`, `const ns = require(…)`,
   * Python `import x.y as z`) and `default` for a default import.
   */
  readonly imported: string;
  readonly package: string;
}

/** One import, `require`, dynamic `import()` or `export … from` of a watched package. */
export interface ImportStatement {
  /** The token the statement is reported at (`import`, `require`, or the Python module name). */
  readonly token: Token;
  readonly specifier: string;
  readonly package: string;
  readonly kind: ImportKind;
}

/** The imports of watched packages in one file. */
export interface FileImports {
  readonly statements: ImportStatement[];
  /** Local names bound by those imports; a later binding of the same name wins. */
  readonly bindings: Map<string, ImportBinding>;
  /** Packages imported with `from x import *`, whose exports may then be used bare. */
  readonly starPackages: string[];
  /** 1 for each token inside an import declaration; those are not uses. */
  readonly declared: Uint8Array;
}

/** Returns the watched package a module specifier refers to, or `null`. */
export type PackageMatcher = (specifier: string) => string | null;

type Local = readonly [imported: string, localToken: number];

interface Declaration {
  readonly kind: ImportKind;
  /** Index of the token the statement is reported at. */
  readonly at: number;
  readonly specifier: string;
  /** First and last token index of the declaration; `from` defaults to `at`. */
  readonly from?: number;
  readonly end: number;
  readonly locals: readonly Local[];
  readonly star?: boolean;
}

interface Context {
  readonly tokens: readonly Token[];
  readonly match: PackageMatcher;
  readonly out: FileImports;
}

/** Most entries read from one import list or destructuring pattern. */
const MAX_LIST = 1000;
const MAX_PATTERN_TOKENS = 400;
const MAX_MODULE_SEGMENTS = 32;
const MAX_ANNOTATION_TOKENS = 64;
const DECLARATION_KEYWORDS = new Set(['const', 'let', 'var']);

const isPunct = (t: Token | undefined, text: string): boolean => t?.kind === 'punct' && t.text === text;
const isName = (t: Token | undefined, text?: string): boolean => t?.kind === 'name' && (text === undefined || t.text === text);
const isString = (t: Token | undefined): boolean => t?.kind === 'string';

/** True when the name at `i` follows `.` or `?.`, so it is a property, not a variable. */
export function isPropertyName(tokens: readonly Token[], i: number): boolean {
  return isPunct(tokens[i - 1], '.') || isPunct(tokens[i - 1], '?.');
}

function context(tokens: readonly Token[], match: PackageMatcher): Context {
  const out: FileImports = { statements: [], bindings: new Map(), starPackages: [], declared: new Uint8Array(tokens.length) };
  return { tokens, match, out };
}

/** Records a declaration when its module is a watched package; returns its last token index. */
function record(ctx: Context, d: Declaration): number {
  const pkg = ctx.match(d.specifier);
  if (pkg === null) return d.end;
  const { out, tokens } = ctx;
  out.statements.push({ token: tokens[d.at]!, specifier: d.specifier, package: pkg, kind: d.kind });
  for (const [imported, index] of d.locals) {
    const local = tokens[index]!.text;
    out.bindings.set(local, { local, imported, package: pkg });
  }
  if (d.star) out.starPackages.push(pkg);
  out.declared.fill(1, d.from ?? d.at, d.end + 1);
  return d.end;
}

/**
 * Finds the imports of watched packages in JavaScript or TypeScript tokens: static `import`
 * (default, named, renamed, namespace, `type` and side-effect forms), `export … from`,
 * `require('…')` with an optional `const x =`, destructuring or `.member`, TypeScript
 * `import x = require('…')` and dynamic `import('…')`. Only string-literal specifiers count.
 */
export function readJsImports(tokens: readonly Token[], match: PackageMatcher): FileImports {
  const ctx = context(tokens, match);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== 'name' || isPropertyName(tokens, i)) continue;
    if (t.text === 'import') i = jsImport(ctx, i);
    else if (t.text === 'export') i = jsExportFrom(ctx, i);
    else if (t.text === 'require') i = jsCall(ctx, i, 'require');
  }
  return ctx.out;
}

function jsImport(ctx: Context, i: number): number {
  const ts = ctx.tokens;
  if (isPunct(ts[i + 1], '(')) return jsCall(ctx, i, 'dynamic-import');
  let j = i + 1;
  const after = ts[j + 1];
  if (isName(ts[j], 'type') && (isPunct(after, '{') || isPunct(after, '*') || (isName(after) && !isName(after, 'from')))) j += 1;
  if (isString(ts[j])) return record(ctx, { kind: 'import', at: i, specifier: ts[j]!.text, end: j, locals: [] });
  const locals: Local[] = [];
  if (isName(ts[j])) {
    // TypeScript `import x = require('p')`: the require call is read on its own.
    if (isPunct(ts[j + 1], '=')) return i;
    locals.push(['default', j]);
    j += isPunct(ts[j + 1], ',') ? 2 : 1;
  }
  if (isPunct(ts[j], '*') && isName(ts[j + 1], 'as') && isName(ts[j + 2])) {
    locals.push(['*', j + 2]);
    j += 3;
  } else if (isPunct(ts[j], '{')) {
    j = namedList(ts, j, locals);
    if (j < 0) return i;
  }
  if (!isName(ts[j], 'from') || !isString(ts[j + 1])) return i;
  return record(ctx, { kind: 'import', at: i, specifier: ts[j + 1]!.text, end: j + 1, locals });
}

/** Reads `{ a, b as c, type d, "e-f" as g }` from the `{` at `open`; returns the index after `}`, or -1. */
function namedList(ts: readonly Token[], open: number, locals: Local[]): number {
  let k = open + 1;
  for (let n = 0; n < MAX_LIST && k < ts.length; n++) {
    if (isPunct(ts[k], '}')) return k + 1;
    if (isName(ts[k], 'type') && (isName(ts[k + 1]) || isString(ts[k + 1])) && !isName(ts[k + 1], 'as')) k += 1;
    const imported = ts[k];
    if (!isName(imported) && !isString(imported)) return -1;
    let local = k;
    // `export { a as "b-c" } from` may name the export with a string; it binds nothing locally.
    if (isName(ts[k + 1], 'as') && (isName(ts[k + 2]) || isString(ts[k + 2]))) local = k + 2;
    if (isName(ts[local])) locals.push([imported!.text, local]);
    k = local + 1;
    if (isPunct(ts[k], ',')) k += 1;
    else if (!isPunct(ts[k], '}')) return -1;
  }
  return -1;
}

function jsExportFrom(ctx: Context, i: number): number {
  const ts = ctx.tokens;
  let j = isName(ts[i + 1], 'type') ? i + 2 : i + 1;
  if (isPunct(ts[j], '*')) {
    j += isName(ts[j + 1], 'as') && (isName(ts[j + 2]) || isString(ts[j + 2])) ? 3 : 1;
  } else if (isPunct(ts[j], '{')) {
    j = namedList(ts, j, []);
    if (j < 0) return i;
  } else return i;
  if (!isName(ts[j], 'from') || !isString(ts[j + 1])) return i;
  return record(ctx, { kind: 'export-from', at: i, specifier: ts[j + 1]!.text, end: j + 1, locals: [] });
}

/**
 * Reads `require('p')` or `import('p')` at `i` (also `import('p', { with: … })`), with the
 * binding before it, if any.
 */
function jsCall(ctx: Context, i: number, kind: 'require' | 'dynamic-import'): number {
  const ts = ctx.tokens;
  if (!isPunct(ts[i + 1], '(') || !isString(ts[i + 2])) return i;
  let end = i + 3;
  if (kind === 'dynamic-import' && isPunct(ts[end], ',')) end = matchingClose(ts, i + 1);
  if (!isPunct(ts[end], ')')) return i;
  let imported = '*';
  if (kind === 'require' && isPunct(ts[end + 1], '.') && isName(ts[end + 2])) {
    imported = ts[end + 2]!.text;
    end += 2;
  }
  const locals: Local[] = [];
  let from = i;
  let k = isName(ts[i - 1], 'await') ? i - 2 : i - 1;
  if (isPunct(ts[k], '=')) {
    k = beforeAnnotation(ts, k);
    if (isName(ts[k]) && !isPropertyName(ts, k)) {
      locals.push([imported, k]);
      from = k;
    } else if (isPunct(ts[k], '}') && imported === '*') {
      const open = matchingOpen(ts, k);
      if (open >= 0) {
        destructured(ts, open, k, locals);
        from = open;
      }
    }
  }
  return record(ctx, { kind, at: i, specifier: ts[i + 2]!.text, from, end, locals });
}

/** Index of the `)` that closes the `(` at `open`, looking ahead a bounded number of tokens; -1 if none. */
function matchingClose(ts: readonly Token[], open: number): number {
  let depth = 0;
  for (let k = open; k < ts.length && k - open < MAX_PATTERN_TOKENS; k++) {
    if (isPunct(ts[k], '(')) depth += 1;
    else if (isPunct(ts[k], ')') && --depth === 0) return k;
  }
  return -1;
}

const isDeclarationKeyword = (t: Token | undefined): boolean => t?.kind === 'name' && DECLARATION_KEYWORDS.has(t.text);

/**
 * Index of the target an `=` at `eq` assigns to: the variable of a TypeScript annotation
 * (`const x: Map<K, V> = …`), or else the token just before `=`.
 */
function beforeAnnotation(ts: readonly Token[], eq: number): number {
  let depth = 0;
  for (let k = eq - 1; k > 0 && eq - k < MAX_ANNOTATION_TOKENS; k--) {
    const t = ts[k]!;
    if (isDeclarationKeyword(t)) break;
    if (t.kind !== 'punct') continue;
    if (t.text === '>' && isPunct(ts[k - 1], '=')) k -= 1; // `=>` of a function type
    else if (')]}>'.includes(t.text)) depth += 1;
    else if ('([{<'.includes(t.text)) {
      if (--depth < 0) break;
    } else if (depth > 0) continue;
    else if (t.text === ':') return isName(ts[k - 1]) && isDeclarationKeyword(ts[k - 2]) ? k - 1 : eq - 1;
    else if (!'.|&?'.includes(t.text)) break;
  }
  return eq - 1;
}

/** Index of the `{` that the `}` at `close` ends, looking back a bounded number of tokens; -1 if none. */
function matchingOpen(ts: readonly Token[], close: number): number {
  let depth = 0;
  for (let k = close; k >= 0 && close - k < MAX_PATTERN_TOKENS; k--) {
    if (isPunct(ts[k], '}')) depth += 1;
    else if (isPunct(ts[k], '{') && --depth === 0) return k;
  }
  return -1;
}

/** Reads `{ a, b: c, d = 1 }` between `open` and `close`; nested patterns and rest elements are left out. */
function destructured(ts: readonly Token[], open: number, close: number, locals: Local[]): void {
  let k = open + 1;
  while (k < close) {
    if (isName(ts[k])) {
      const renamed = isPunct(ts[k + 1], ':');
      const local = renamed ? k + 2 : k;
      const ends = local + 1 === close || isPunct(ts[local + 1], ',') || isPunct(ts[local + 1], '=');
      if (isName(ts[local]) && ends) locals.push([ts[k]!.text, local]);
    }
    k = nextEntry(ts, k, close);
  }
}

/** Index after the next `,` at bracket depth 0 before `close`, or `close`. */
function nextEntry(ts: readonly Token[], k: number, close: number): number {
  let depth = 0;
  for (; k < close; k++) {
    const t = ts[k]!;
    if (t.kind !== 'punct') continue;
    if ('([{'.includes(t.text)) depth += 1;
    else if (')]}'.includes(t.text)) depth -= 1;
    else if (t.text === ',' && depth === 0) return k + 1;
  }
  return close;
}

/**
 * Finds the imports of watched packages in Python tokens: `import a.b`, `import a.b as z`
 * (several per statement), `from a.b import x, y as z` with or without parentheses, and
 * `from a import *`. Relative imports (`from . import x`) are the project's own and skipped.
 */
export function readPythonImports(tokens: readonly Token[], match: PackageMatcher): FileImports {
  const ctx = context(tokens, match);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== 'name' || isPropertyName(tokens, i)) continue;
    if (t.text === 'from') i = pythonFrom(ctx, i);
    else if (t.text === 'import') i = pythonImport(ctx, i);
  }
  return ctx.out;
}

/** Reads a dotted module name `a.b.c` at `k`; `end` is the index after it. */
function dotted(ts: readonly Token[], k: number): { text: string; end: number } | null {
  if (!isName(ts[k])) return null;
  const parts = [ts[k]!.text];
  let end = k + 1;
  while (parts.length < MAX_MODULE_SEGMENTS && isPunct(ts[end], '.') && isName(ts[end + 1])) {
    parts.push(ts[end + 1]!.text);
    end += 2;
  }
  return { text: parts.join('.'), end };
}

function pythonFrom(ctx: Context, i: number): number {
  const ts = ctx.tokens;
  const module = dotted(ts, i + 1);
  if (!module || !isName(ts[module.end], 'import')) return i;
  let k = module.end + 1;
  if (isPunct(ts[k], '*')) {
    return record(ctx, { kind: 'python-from', at: i + 1, specifier: module.text, from: i, end: k, locals: [], star: true });
  }
  const paren = isPunct(ts[k], '(');
  if (paren) k += 1;
  const locals: Local[] = [];
  for (let n = 0; n < MAX_LIST && isName(ts[k]); n++) {
    const local = isName(ts[k + 1], 'as') && isName(ts[k + 2]) ? k + 2 : k;
    locals.push([ts[k]!.text, local]);
    k = local + 1;
    if (!isPunct(ts[k], ',')) break;
    k += 1;
  }
  const end = paren && isPunct(ts[k], ')') ? k : k - 1;
  return record(ctx, { kind: 'python-from', at: i + 1, specifier: module.text, from: i, end, locals });
}

function pythonImport(ctx: Context, i: number): number {
  const ts = ctx.tokens;
  let k = i + 1;
  for (let n = 0; n < MAX_LIST; n++) {
    const module = dotted(ts, k);
    if (!module) break;
    // `import a.b` binds `a`; `import a.b as z` binds `z`. Both name the whole module.
    const alias = isName(ts[module.end], 'as') && isName(ts[module.end + 1]);
    const local = alias ? module.end + 1 : k;
    const end = alias ? local : module.end - 1;
    record(ctx, { kind: 'python-import', at: k, specifier: module.text, end, locals: [['*', local]] });
    k = end + 1;
    if (!isPunct(ts[k], ',')) break;
    k += 1;
  }
  return k - 1;
}
