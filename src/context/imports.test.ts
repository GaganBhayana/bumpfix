import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPropertyName, readJsImports, readPythonImports, type FileImports, type PackageMatcher } from './imports.ts';
import { lexJs, lexPython } from './lex.ts';

/** Matches `pkg` and `@scope/tool` with their subpaths, as an npm caller would. */
const npm: PackageMatcher = (spec) => ['pkg', '@scope/tool'].find((p) => spec === p || spec.startsWith(`${p}/`)) ?? null;
/** Matches the Python module `pkg` and its submodules. */
const pypi: PackageMatcher = (module) => (module === 'pkg' || module.startsWith('pkg.') ? 'pkg' : null);

const js = (source: string): FileImports => readJsImports(lexJs(source), npm);
const py = (source: string): FileImports => readPythonImports(lexPython(source), pypi);

/** `line:col kind specifier` for each statement. */
const statements = (found: FileImports): string[] =>
  found.statements.map((s) => `${s.token.line}:${s.token.col} ${s.kind} ${s.specifier}`);
/** `local=imported` for each binding. */
const bindings = (found: FileImports): string[] => [...found.bindings.values()].map((b) => `${b.local}=${b.imported}`);

test('reads named, default, namespace and renamed imports', () => {
  const found = js(
    [
      "import { parse, format } from 'pkg';",
      "import thing from 'pkg/sub';",
      "import * as P from '@scope/tool';",
      "import { parse as p, type Opts, default as d } from 'pkg';",
      "import first, { second } from 'pkg';",
      "import other, * as all from 'pkg';",
    ].join('\n'),
  );
  assert.deepEqual(statements(found), [
    '1:1 import pkg',
    '2:1 import pkg/sub',
    '3:1 import @scope/tool',
    '4:1 import pkg',
    '5:1 import pkg',
    '6:1 import pkg',
  ]);
  assert.deepEqual(bindings(found), [
    // `parse` is bound twice; the last import of a name wins.
    'parse=parse',
    'format=format',
    'thing=default',
    'P=*',
    'p=parse',
    'Opts=Opts',
    'd=default',
    'first=default',
    'second=second',
    'other=default',
    'all=*',
  ]);
  assert.equal(found.statements[2]!.package, '@scope/tool');
});

test('reads type-only, side-effect and string-named imports', () => {
  const found = js(
    [
      "import type { Opts } from 'pkg';",
      "import type Def from 'pkg';",
      "import type from 'pkg';",
      "import 'pkg/register';",
      'import { "a-b" as ab } from \'pkg\';',
    ].join('\n'),
  );
  assert.equal(found.statements.length, 5);
  assert.deepEqual(bindings(found), ['Opts=Opts', 'Def=default', 'type=default', 'ab=a-b']);
});

test('reads require, destructuring, members, import-equals, dynamic import and export from', () => {
  const found = js(
    [
      "const whole = require('pkg');",
      "const { run, stop: halt, opts = {}, ...rest } = require('pkg/sub');",
      "const go = require('@scope/tool/x').go;",
      "import legacy = require('pkg');",
      "const m = await import('@scope/tool');",
      "const { lazy } = await import('pkg');",
      "export { run as start } from 'pkg/run';",
      "export * from 'pkg';",
      "export * as ns from 'pkg';",
      "export type { Opts } from 'pkg';",
      "load(import('pkg'));",
    ].join('\n'),
  );
  assert.deepEqual(statements(found), [
    '1:15 require pkg',
    '2:49 require pkg/sub',
    '3:12 require @scope/tool/x',
    '4:17 require pkg',
    '5:17 dynamic-import @scope/tool',
    '6:24 dynamic-import pkg',
    '7:1 export-from pkg/run',
    '8:1 export-from pkg',
    '9:1 export-from pkg',
    '10:1 export-from pkg',
    '11:6 dynamic-import pkg',
  ]);
  // `export … from` binds nothing locally; a rest element is left out.
  assert.deepEqual(bindings(found), ['whole=*', 'run=run', 'halt=stop', 'opts=opts', 'go=go', 'legacy=*', 'm=*', 'lazy=lazy']);
});

test('a TypeScript annotation does not hide the bound variable', () => {
  const found = js(
    [
      "const a: Foo = require('pkg');",
      "let b: Map<string, Set<Foo>> = require('pkg');",
      "export const c: { run(): void } | null = require('pkg');",
      "var d: (x: number) => Foo = require('pkg').d;",
      'const o = cond ? left : right',
      "e = require('pkg')",
      'switch (v) { default: f = require(\'pkg\') }',
    ].join('\n'),
  );
  assert.deepEqual(bindings(found), ['a=*', 'b=*', 'c=*', 'd=d', 'e=*', 'f=*']);
});

test('reads string export names and dynamic imports with attributes', () => {
  const found = js(
    [
      "export { a as \"b-c\", \"d\" as \"e\" } from 'pkg';",
      "const m = await import('pkg/data', { with: { type: 'json' } });",
      "import('pkg', opts(1));",
      "import('pkg', { with: {} };",
    ].join('\n'),
  );
  assert.deepEqual(statements(found), ['1:1 export-from pkg', '2:17 dynamic-import pkg/data', '3:1 dynamic-import pkg']);
  assert.deepEqual(bindings(found), ['m=*']);
});

test('marks declaration tokens so they are not read as uses', () => {
  const source = "import { a as b } from 'pkg';\nconst { c } = require('pkg');\nb(c);";
  const tokens = lexJs(source);
  const found = readJsImports(tokens, npm);
  const uses = tokens.filter((t, i) => t.kind === 'name' && found.declared[i] === 0).map((t) => t.text);
  assert.deepEqual(uses, ['const', 'b', 'c']);
});

test('ignores other packages, look-alike names, non-literal specifiers and property names', () => {
  const found = js(
    [
      "import { a } from 'pkgx';",
      "import { b } from 'other/pkg';",
      "const c = require(name);",
      "const d = require(`pkg`);",
      "const e = module.require('pkg');",
      "const f = import.meta.resolve('pkg');",
      "x.import('pkg'); y.require('pkg');",
      "require.resolve('pkg');",
    ].join('\n'),
  );
  // Only the backtick template without substitutions is a literal specifier.
  assert.deepEqual(statements(found), ['4:11 require pkg']);
  assert.deepEqual(bindings(found), ['d=*']);
});

test('imports only in comments or strings are not read', () => {
  const found = js(
    [
      "// import { a } from 'pkg';",
      "/* const b = require('pkg'); */",
      "const s = \"import { c } from 'pkg'\";",
      "const t = `${\"require('pkg')\"}`;",
      'const re = /import x from "pkg"/;',
    ].join('\n'),
  );
  assert.deepEqual(found.statements, []);
});

test('malformed imports are skipped without reading past them', () => {
  const found = js("import { a, from 'pkg';\nimport { b } 'pkg';\nimport { c } from 'pkg';");
  assert.deepEqual(statements(found), ['3:1 import pkg']);
  assert.deepEqual(bindings(found), ['c=c']);
});

test('Python: import x.y as z, plain and multiple module imports', () => {
  const found = py('import pkg.sub as z\nimport pkg\nimport os, pkg.core.io, pkg.extra as extra\nimport pkgx\n');
  assert.deepEqual(statements(found), [
    '1:8 python-import pkg.sub',
    '2:8 python-import pkg',
    '3:12 python-import pkg.core.io',
    '3:25 python-import pkg.extra',
  ]);
  // `import pkg.core.io` binds `pkg` (again); `as` binds the alias instead.
  assert.deepEqual(bindings(found), ['z=*', 'pkg=*', 'extra=*']);
});

test('Python: from-imports with renames, parentheses, star and relative imports', () => {
  const found = py(
    [
      'from pkg.sub import load as read_it, dump',
      'from pkg import (',
      '    a,',
      '    b as c,  # trailing comment',
      ')',
      'from pkg import *',
      'from . import load',
      'from .pkg import x',
      'from __future__ import annotations',
      'yield from pkg',
    ].join('\n'),
  );
  assert.deepEqual(statements(found), ['1:6 python-from pkg.sub', '2:6 python-from pkg', '6:6 python-from pkg']);
  assert.deepEqual(bindings(found), ['read_it=load', 'dump=dump', 'a=a', 'c=b']);
  assert.deepEqual(found.starPackages, ['pkg']);
});

test('Python: imports in comments, strings and docstrings are not read', () => {
  const found = py('# import pkg\n"""\nfrom pkg import a\n"""\ns = "import pkg"\n');
  assert.deepEqual(found.statements, []);
});

test('Python: an import in an indented block or after ; is read', () => {
  const found = py('if TYPE_CHECKING:\n    from pkg import Opts\nx = 1; import pkg.io as io\n');
  assert.deepEqual(bindings(found), ['Opts=Opts', 'io=*']);
});

test('isPropertyName is true after . and ?.', () => {
  const tokens = lexJs('a.b; c?.d; e');
  const at = (text: string): number => tokens.findIndex((t) => t.text === text);
  assert.deepEqual([at('b'), at('d'), at('e')].map((i) => isPropertyName(tokens, i)), [true, true, false]);
});

test('reading imports from a large file stays linear', () => {
  const line = "import { a as b } from 'pkg'; const { c } = require('pkg'); b(c); // import d from 'pkg'\n";
  const started = performance.now();
  const found = js(line.repeat(20_000));
  assert.equal(found.statements.length, 40_000);
  assert.ok(performance.now() - started < 2000);
});
