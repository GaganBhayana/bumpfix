import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lexJs, lexPython, MAX_STRING_TOKEN_TEXT, type Token } from './lex.ts';

const names = (tokens: readonly Token[]): string[] => tokens.filter((t) => t.kind === 'name').map((t) => t.text);
const strings = (tokens: readonly Token[]): string[] => tokens.filter((t) => t.kind === 'string').map((t) => t.text);

test('JS comments, strings and regular expressions produce no names', () => {
  const tokens = lexJs([
    '// a() in a line comment',
    '/* b() in a block',
    '   comment */ const x = "c()" + \'d\\\'e()\';',
    "const re = /f'g\"/g; const y = x / 2 / h;",
    'const t = `i ${j(`k ${l}`)} m`;',
  ].join('\n'));
  assert.deepEqual(names(tokens), ['const', 'x', 'const', 're', 'const', 'y', 'x', 'h', 'const', 't', 'j', 'l']);
  assert.deepEqual(strings(tokens), ['c()', "d\\'e()", '', '', '', '', '']);
});

test('JS regex classes may hold slashes, and a regex after return or ( is still a regex', () => {
  assert.deepEqual(names(lexJs('return /[/]a()/.test(s)')), ['return', 'test', 's']);
  assert.deepEqual(names(lexJs('f(/"/, b)')), ['f', 'b']);
  // After a name or `)` a slash divides.
  assert.deepEqual(names(lexJs('a / b / c; (d) / e')), ['a', 'b', 'c', 'd', 'e']);
});

test('JS keeps line and column, also across multi-line strings and comments', () => {
  const tokens = lexJs('/*\n\n*/ `a\nb` x\n  y');
  const x = tokens.find((t) => t.text === 'x')!;
  const y = tokens.find((t) => t.text === 'y')!;
  assert.deepEqual([x.line, x.col], [4, 4]);
  assert.deepEqual([y.line, y.col], [5, 3]);
});

test('JS unterminated strings end at the line and shebangs are skipped', () => {
  assert.deepEqual(names(lexJs("#!/usr/bin/env node a\nconst s = 'open\nnext()")), ['const', 's', 'next']);
});

test('a string line continuation with CRLF does not end the string', () => {
  assert.deepEqual(names(lexJs("s = 'a\\\r\nb()'; next()\r\n")), ['s', 'next']);
  assert.deepEqual(names(lexPython("s = 'a\\\r\nb()'; nxt()\r\n")), ['s', 'nxt']);
});

test('JS a regex may start a template substitution', () => {
  const tokens = lexJs('function g() {\n  u = `${/"a(/.test(s) ? 1 : 2}`;\n}\nnext(`x`)');
  assert.deepEqual(names(tokens), ['function', 'g', 'u', 'test', 's', 'next']);
  // A later piece of the same template opens a substitution too.
  assert.deepEqual(names(lexJs('`${a}b${/c/}`')), ['a']);
});

test('JS lexes ?. and ... as single tokens but not ?.5', () => {
  const punct = lexJs('a?.b; [...c]; x?.5:1').filter((t) => t.kind === 'punct').map((t) => t.text);
  assert.deepEqual(punct, ['?.', ';', '[', '...', ']', ';', '?', ':']);
});

test('long string contents are not kept', () => {
  const long = 'x'.repeat(MAX_STRING_TOKEN_TEXT + 1);
  assert.deepEqual(strings(lexJs(`'${long}' 'short'`)), ['', 'short']);
});

test('Python comments and strings of every form produce no names', () => {
  const tokens = lexPython([
    '# a() comment',
    'x = """b()',
    "c()\"\"\" + r'd\\'' + f\"{e()}\" + rb'g' + '''h'''",
    'y = u"i" if z else F"j"',
  ].join('\n'));
  assert.deepEqual(names(tokens), ['x', 'y', 'if', 'z', 'else']);
});

test('Python line ends outside brackets and after no continuation become end tokens', () => {
  const tokens = lexPython('from a import (b,\n  c)\nimport d; import e \\\n  .f\n\n');
  const shape = tokens.map((t) => (t.kind === 'end' ? ';' : t.text)).join(' ');
  assert.equal(shape, 'from a import ( b , c ) ; import d ; import e . f ;');
});

test('lexing pathological input stays fast', () => {
  const started = performance.now();
  lexJs('= /'.repeat(100_000));
  lexJs('`${'.repeat(50_000));
  lexPython("'''".repeat(1) + "\\'".repeat(100_000));
  lexJs('/*'.repeat(100_000));
  lexJs(`x = /[${'/'.repeat(200_000)}`);
  assert.ok(performance.now() - started < 2000);
});
