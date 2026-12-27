import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJestLog } from '../logs/jest.ts';
import { parsePytestLog } from '../logs/pytest.ts';
import { parseTscLog } from '../logs/tsc.ts';
import {
  diagnosticNames,
  findCallSites,
  isScannedPath,
  MAX_SNIPPET_LENGTH,
  snippetAt,
  type CallSite,
  type CallSiteDiagnostic,
  type CallSiteOptions,
  type CallSiteReport,
  type RepoView,
} from './callsites.ts';

type Tree = Record<string, string | null | Error>;

/** An in-memory repository; an `Error` entry makes `read` throw. Records the paths read. */
function repo(tree: Tree): RepoView & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    list: () => Object.keys(tree),
    read: async (path) => {
      reads.push(path);
      const entry = tree[path];
      if (entry instanceof Error) throw entry;
      return entry ?? null;
    },
  };
}

const diag = (message: string, file: string | null = null): CallSiteDiagnostic => ({ message, file });

async function find(
  tree: Tree,
  packages: readonly string[],
  messages: readonly string[],
  options: CallSiteOptions = {},
): Promise<CallSiteReport> {
  const result = await findCallSites(messages.map((m) => diag(m)), packages, repo(tree), options);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** `file:line:col name via text` for each call site. */
const sites = (report: CallSiteReport): string[] =>
  report.callSites.map((s: CallSite) => `${s.file}:${s.line}:${s.col} ${s.name} ${s.via} ${s.text}`);

test('finds named, default, namespace and renamed imports and their call sites', async () => {
  const tree = {
    'src/named.ts': "import { parse, format } from 'pkg';\nparse(x);\nformat(y);",
    'src/default.ts': "import pkg from 'pkg';\npkg.parse(x);\npkg(y);",
    'src/ns.ts': "import * as P from 'pkg';\nconst v = P.parse(x) + P.other();",
    'src/renamed.ts': "import { parse as p, type Opts } from 'pkg';\nconst parse = 1;\np(parse);",
  };
  const report = await find(tree, ['pkg'], ["Property 'parse' does not exist on type 'typeof import(\"pkg\")'."]);
  assert.deepEqual(report.names, ['parse']);
  assert.deepEqual(
    report.imports.map((i) => `${i.file}:${i.line}:${i.col} ${i.kind} ${i.specifier}`),
    ['src/default.ts:1:1 import pkg', 'src/named.ts:1:1 import pkg', 'src/ns.ts:1:1 import pkg', 'src/renamed.ts:1:1 import pkg'],
  );
  assert.deepEqual(sites(report), [
    'src/default.ts:2:1 parse member pkg.parse',
    'src/named.ts:2:1 parse binding parse',
    'src/ns.ts:2:11 parse member P.parse',
    // The local `parse` on line 2 is not the import; only `p` refers to the package's `parse`.
    'src/renamed.ts:3:1 parse binding p',
  ]);
  assert.equal(report.callSites[0]!.package, 'pkg');
  assert.equal(report.callSites[1]!.snippet, 'parse(x);');
  assert.equal(report.filesRead, 4);
});

test('a default import counts when the diagnostic is about the default export or names the local', async () => {
  const tree = { 'a.ts': "import thing, { other } from 'pkg';\nthing();\nother();" };
  const byDefault = await find(tree, ['pkg'], ['Module \'"pkg"\' has no default export.']);
  assert.deepEqual(sites(byDefault), ['a.ts:2:1 default binding thing']);
  const byLocal = await find(tree, ['pkg'], ['thing is not a function']);
  assert.deepEqual(sites(byLocal), ['a.ts:2:1 thing binding thing']);
});

test('matches subpaths, scoped packages, require, dynamic import and export from', async () => {
  const tree = {
    'lib/a.js': [
      "const whole = require('pkg');",
      "const { run, stop: halt } = require('pkg/sub');",
      "const go = require('@scope/tool/x').go;",
      'whole.run(); run(); halt(); go();',
    ].join('\n'),
    'lib/b.mjs': "const m = await import('@scope/tool');\nm.run();\nexport { run } from 'pkg/run';\nexport * from 'pkg';",
    'lib/c.cjs': "const other = require('pkgx'); const y = require('other'); other.run(); run();",
  };
  const report = await find(tree, ['pkg', '@scope/tool'], ["run is not a function", "Cannot read properties of undefined (reading 'stop')", "'go' is deprecated."]);
  assert.deepEqual(report.names, ['run', 'stop', 'go']);
  assert.deepEqual(
    report.imports.map((i) => `${i.file}:${i.line} ${i.kind} ${i.specifier} ${i.package}`),
    [
      'lib/a.js:1 require pkg pkg',
      'lib/a.js:2 require pkg/sub pkg',
      'lib/a.js:3 require @scope/tool/x @scope/tool',
      'lib/b.mjs:1 dynamic-import @scope/tool @scope/tool',
      'lib/b.mjs:3 export-from pkg/run pkg',
      'lib/b.mjs:4 export-from pkg pkg',
    ],
  );
  assert.deepEqual(sites(report), [
    'lib/a.js:4:1 run member whole.run',
    'lib/a.js:4:14 run binding run',
    'lib/a.js:4:21 stop binding halt',
    'lib/a.js:4:29 go binding go',
    'lib/b.mjs:2:1 run member m.run',
  ]);
});

test('TypeScript import-equals and type-only imports bind names', async () => {
  const tree = { 'a.ts': "import x = require('pkg');\nimport type { Opts } from 'pkg';\nx.make(o as Opts);" };
  const report = await find(tree, ['pkg'], ["Property 'make' does not exist", "Type 'Opts' is not generic."]);
  assert.deepEqual(sites(report), ['a.ts:3:1 make member x.make', 'a.ts:3:13 Opts binding Opts']);
});

test('Python: import x.y as z, from-imports with renames, star imports and relative imports', async () => {
  const tree = {
    'app/a.py': 'import pkg.sub as z\nimport pkg\nz.load(1)\npkg.sub.load(2)\n',
    'app/b.py': 'from pkg.sub import (\n    load as read_it,\n    dump,\n)\nread_it(load=3)\ndump()\n',
    'app/c.py': 'from pkg import *\nload()\n',
    'app/d.py': 'from . import load\nfrom .pkg import load as x\nload()\nx()\n',
    'app/e.pyi': 'from pkg import load\ndef f(load: int = 1) -> None: ...\n',
  };
  const report = await find(tree, ['pkg'], ["AttributeError: module 'pkg.sub' has no attribute 'load'"]);
  assert.deepEqual(report.names, ['sub', 'load']);
  assert.deepEqual(
    report.imports.map((i) => `${i.file}:${i.line}:${i.col} ${i.kind} ${i.specifier}`),
    [
      'app/a.py:1:8 python-import pkg.sub',
      'app/a.py:2:8 python-import pkg',
      'app/b.py:1:6 python-from pkg.sub',
      'app/c.py:1:6 python-from pkg',
      'app/e.pyi:1:6 python-from pkg',
    ],
  );
  assert.deepEqual(sites(report), [
    'app/a.py:3:1 load member z.load',
    'app/a.py:4:1 sub member pkg.sub',
    // `load=3` is a keyword argument, not a use.
    'app/b.py:5:1 load binding read_it',
    'app/c.py:2:1 load binding load',
  ]);
});

test('Python package names match by lowercase module name with - read as _', async () => {
  const tree = { 'a.py': 'import my_lib.core\nfrom My_Lib import thing\nthing()' };
  const report = await find(tree, ['My-Lib'], ["cannot import name 'thing' from 'my_lib'"]);
  assert.deepEqual(report.imports.map((i) => i.specifier), ['my_lib.core', 'My_Lib']);
  assert.deepEqual(sites(report), ['a.py:3:1 thing binding thing']);
});

test('identifiers only in comments and strings are not call sites', async () => {
  const tree = {
    'a.ts': [
      "import { parse } from 'pkg';",
      '// parse(x) used to work',
      '/* parse() */ const s = "parse(y)"; const t = `parse ${1}`;',
      'const re = /parse\\(/;',
    ].join('\n'),
    'b.py': 'from pkg import parse\n# parse(x)\ns = """parse()\n"""\n',
    // Mentions the package only in a comment and a string: not an import.
    'c.ts': "// import { parse } from 'pkg'\nconst s = \"require('pkg')\"; parse();",
  };
  const report = await find(tree, ['pkg'], ["'parse' is deprecated"]);
  assert.deepEqual(report.imports.map((i) => i.file), ['a.ts', 'b.py']);
  assert.deepEqual(report.callSites, []);
});

test('a member access counts on any value in a file that imports the package, and nowhere else', async () => {
  const tree = {
    'a.ts': "import { Client } from 'pkg';\nconst c = new Client();\nc.fetchAll?.();\nc?.fetchAll();",
    'b.ts': 'const c = make();\nc.fetchAll();',
  };
  const report = await find(tree, ['pkg'], ["Property 'fetchAll' does not exist on type 'Client'."]);
  assert.deepEqual(sites(report), ['a.ts:2:15 Client binding Client', 'a.ts:3:3 fetchAll member .fetchAll', 'a.ts:4:4 fetchAll member .fetchAll']);
  assert.equal(report.callSites[1]!.package, null);
});

test('object keys and parameter names are not uses of an import', async () => {
  const tree = { 'a.ts': "import { parse } from 'pkg';\nconst o = { parse: 1, x: parse };\nfunction f(parse: string) {}" };
  const report = await find(tree, ['pkg'], ["'parse' is deprecated"]);
  assert.deepEqual(sites(report), ['a.ts:2:26 parse binding parse']);
});

test('skips node_modules, vendored and generated paths', async () => {
  const code = "import { parse } from 'pkg';\nparse();";
  const tree: Tree = {};
  for (const path of [
    'node_modules/pkg/index.js',
    'packages/web/node_modules/pkg/a.ts',
    'vendor/a.js',
    'third_party/x/a.py',
    '.venv/lib/site-packages/pkg/a.py',
    'dist/index.js',
    'web/.next/a.js',
    'src/app.min.js',
    'src/api_pb2.py',
    'src/schema.generated.ts',
    'README.md',
    'src/ok.ts',
  ]) tree[path] = code;
  const view = repo(tree);
  const result = await findCallSites([diag("'parse'")], ['pkg'], view);
  assert.ok(result.ok);
  assert.deepEqual(view.reads, ['src/ok.ts']);
  assert.equal(isScannedPath('src/types.d.ts'), true);
  assert.equal(isScannedPath('src/a.vue'), false);
});

test('caps files read and reads files named in diagnostics first', async () => {
  const tree: Tree = {};
  for (let i = 0; i < 5; i++) tree[`src/f${i}.ts`] = "import { a } from 'pkg';\na();";
  const view = repo(tree);
  const result = await findCallSites([diag("'a'", './src/f3.ts'), diag("'a'", 'missing.ts')], ['pkg'], view, { maxFiles: 2 });
  assert.ok(result.ok);
  assert.deepEqual(view.reads, ['src/f3.ts', 'src/f0.ts']);
  assert.equal(result.value.filesRead, 2);
  assert.equal(result.value.filesNotRead, 3);
  assert.equal(result.value.truncated, false);
});

test('an absolute CI path in a diagnostic is matched to the listed file it ends with', async () => {
  const tree: Tree = {};
  for (const name of ['a', 'b', 'c']) tree[`src/${name}.ts`] = "import { a } from 'pkg';\na();";
  tree['lib/src/c.ts'] = "import { a } from 'pkg';\na();";
  const view = repo(tree);
  const diagnostics = [
    diag("'a'", '/home/runner/work/repo/repo/lib/src/c.ts'),
    diag("'a'", 'C:\\a\\repo\\src\\b.ts'),
    diag("'a'", '/home/runner/work/repo/repo/lib/src/c.ts'),
    diag("'a'", `/${'x/'.repeat(600)}src/a.ts`),
  ];
  const result = await findCallSites(diagnostics, ['pkg'], view, { maxFiles: 2 });
  assert.ok(result.ok);
  // The longest listed suffix wins (lib/src/c.ts, not src/c.ts); an over-long path is ignored.
  assert.deepEqual(view.reads, ['lib/src/c.ts', 'src/b.ts']);
});

test('hidden characters in identifiers never reach names or call-site text', async () => {
  // ZWJ (U+200D) and ZWNJ (U+200C) are ID_Continue, so they can sit inside identifiers.
  const names = diagnosticNames([diag("Property 'pa\u200drse' does not exist"), diag("'format'")]);
  assert.deepEqual(names, ['format']);
  const report = await find({ 'a.ts': "import * as n\u200cs from 'pkg';\nn\u200cs.format();" }, ['pkg'], ["'format'"]);
  assert.deepEqual(sites(report), ['a.ts:2:1 format member ns.format']);
  for (const s of report.callSites) assert.doesNotMatch(`${s.name}${s.text}${s.snippet}`, /[\u200c\u200d]/);
});

test('caps call sites and imports, marks the report truncated and stops reading when both are full', async () => {
  const tree: Tree = {};
  for (let i = 0; i < 4; i++) tree[`f${i}.ts`] = "import { a } from 'pkg';\na(); a(); a();";
  const some = await find(tree, ['pkg'], ["'a'"], { maxCallSites: 4 });
  assert.equal(some.callSites.length, 4);
  assert.equal(some.imports.length, 4);
  assert.equal(some.truncated, true);
  assert.equal(some.filesRead, 4);
  const full = await find(tree, ['pkg'], ["'a'"], { maxCallSites: 2, maxImports: 1 });
  assert.deepEqual([full.callSites.length, full.imports.length, full.filesRead, full.filesNotRead, full.truncated], [2, 1, 1, 3, true]);
});

test('caps the text scanned per file and counts unreadable files instead of failing', async () => {
  const big = `import { a } from 'pkg';\na();\n${' '.repeat(5000)}a();`;
  const report = await find(
    { 'big.ts': big, 'gone.ts': null, 'broken.ts': new Error('EACCES'), 'odd.ts': 42 as unknown as string },
    ['pkg'],
    ["'a'"],
    { maxFileLength: 100 },
  );
  assert.deepEqual(sites(report), ['big.ts:2:1 a binding a']);
  assert.equal(report.filesTruncated, 1);
  assert.equal(report.filesUnreadable, 3);
  assert.equal(report.filesRead, 4);
});

test('refuses listed paths with control or bidi characters and fails when list fails', async () => {
  const report = await find({ 'a\u202e.ts': "import 'pkg'", 'ok.ts': "import 'pkg'", '': '' }, ['pkg'], []);
  assert.deepEqual([report.pathsRefused, report.imports.length], [2, 1]);
  const failing: RepoView = { list: () => Promise.reject(new Error('boom')), read: () => null };
  assert.deepEqual(await findCallSites([], ['pkg'], failing), { ok: false, error: 'listing the repository failed' });
  const notArray = { list: () => 'a.ts', read: () => null } as unknown as RepoView;
  assert.equal((await findCallSites([], ['pkg'], notArray)).ok, false);
});

test('rejects invalid input with a result and invalid caps with a TypeError', async () => {
  const view = repo({});
  for (const packages of [['bad name'], ['a\u202eb'], [''], [42]] as unknown as string[][]) {
    const result = await findCallSites([], packages, view);
    assert.equal(result.ok, false);
  }
  assert.equal((await findCallSites([{ message: 1 }] as unknown as CallSiteDiagnostic[], ['pkg'], view)).ok, false);
  assert.equal((await findCallSites([], ['pkg'], {} as RepoView)).ok, false);
  await assert.rejects(findCallSites([], ['pkg'], view, { maxFiles: 0 }), TypeError);
  const empty = await find({ 'a.ts': "import 'pkg'" }, [], ["'a'"]);
  assert.deepEqual([empty.filesRead, empty.imports.length], [0, 0]);
});

test('snippets are one line, capped, and free of control and bidi characters', () => {
  const text = `first\n\tconst x = a(\u202e'evil'\u202c);\u0007 \r\nlast`;
  assert.equal(snippetAt(text, text.indexOf('a(')), "const x = a( 'evil' );");
  const long = `${'x'.repeat(500)}a()${'y'.repeat(500)}`;
  const snippet = snippetAt(long, 500);
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
  assert.ok(snippet.length <= MAX_SNIPPET_LENGTH + 2);
  assert.ok(snippet.includes('a()'));
});

test('takes identifiers from tsc, Jest and pytest diagnostics', () => {
  const tsc = parseTscLog(
    [
      "src/a.ts(3,10): error TS2305: Module '\"pkg\"' has no exported member 'createStore'.",
      "src/b.ts(4,1): error TS2339: Property 'then' does not exist on type 'string'.",
      "src/c.ts(5,1): error TS2322: Type 'number' is not assignable to type 'Options'.",
    ].join('\n'),
  );
  assert.ok(tsc.ok);
  const pytest = parsePytestLog(
    [
      '___ test_x ___',
      'E   TypeError: Client.fetch() got an unexpected keyword argument \'timeout\'',
      'tests/test_x.py:3: TypeError',
      '=== short test summary info ===',
      "FAILED tests/test_x.py::test_x - TypeError: Client.fetch() got an unexpected keyword argument 'timeout'",
    ].join('\n'),
  );
  assert.ok(pytest.ok);
  const jest = parseJestLog(
    [' FAIL src/a.test.ts', '  ● suite › renders', '', '    TypeError: (0 , _pkg.makeThing) is not a function', '', '      at Object.<anonymous> (src/a.test.ts:5:3)'].join('\n'),
  );
  assert.ok(jest.ok);
  const names = diagnosticNames([
    ...tsc.value.diagnostics,
    ...pytest.value.failures,
    ...jest.value.failures,
    diag('TypeError: lib.Widget is not a constructor'),
    diag("NameError: name 'helper' is not defined"),
    diag("Type 'A' isn't assignable to 'B'"),
  ]);
  assert.deepEqual(names, ['createStore', 'then', 'Options', 'timeout', 'fetch', 'makeThing', 'Widget', 'helper', 'A']);
});

test('scanning a large file stays linear', async () => {
  const line = "import { a as b } from 'pkg'; b(/re/, `t${b}`, 'x', c.a); // b\n";
  const report = await find({ 'big.ts': line.repeat(15_000) }, ['pkg'], ["'a'"], { maxCallSites: 100_000, maxImports: 100_000 });
  assert.equal(report.callSites.length, 15_000 * 3);
  assert.equal(report.imports.length, 15_000);
});

test('@types/node matches imports of Node built-in modules', async () => {
  const tree = {
    'src/a.ts': "import { readFileSync } from 'node:fs';\nimport fs from 'fs';\nimport { readFile } from 'fs/promises';\nreadFileSync('x'); fs.readFileSync('y');",
    'src/b.ts': "import { readFileSync } from 'fs-extra';\nreadFileSync('z');",
  };
  const report = await find(tree, ['@types/node'], ["Property 'readFileSync' does not exist on type 'typeof import(\"fs\")'."]);
  assert.deepEqual(
    report.imports.map((i) => `${i.file}:${i.line} ${i.specifier} ${i.package}`),
    ['src/a.ts:1 node:fs @types/node', 'src/a.ts:2 fs @types/node', 'src/a.ts:3 fs/promises @types/node'],
  );
  assert.deepEqual(sites(report), ['src/a.ts:4:1 readFileSync binding readFileSync', 'src/a.ts:4:20 readFileSync member fs.readFileSync']);
});

test('refuses package names that would match relative or absolute module paths', async () => {
  const view = repo({ 'src/a.ts': "import { helper } from './util';\nhelper();" });
  for (const name of ['.', '..', './util', '/abs', 'a\\b']) {
    const result = await findCallSites([diag("'helper'")], [name], view);
    assert.equal(result.ok, false, name);
  }
  assert.deepEqual(view.reads, []);
});

test('reads a file named in a diagnostic under an output or generated path, never under a dependency path', async () => {
  const code = "import webpack from 'webpack';\nwebpack.optimize.x;";
  const tree: Tree = {
    'build/webpack.config.ts': code,
    'src/generated/api.ts': code,
    'dist/other.js': code,
    'node_modules/webpack/types.d.ts': code,
    'packages/a/vendor/w.ts': code,
  };
  const view = repo(tree);
  const diagnostics = [
    diag("Property 'optimize' does not exist", '/home/runner/work/r/r/build/webpack.config.ts'),
    diag("Property 'optimize' does not exist", 'src/generated/api.ts'),
    diag("Property 'optimize' does not exist", 'node_modules/webpack/types.d.ts'),
    diag("Property 'optimize' does not exist", 'packages/a/vendor/w.ts'),
  ];
  const result = await findCallSites(diagnostics, ['webpack'], view);
  assert.ok(result.ok);
  // Only the named output and generated files; dist/other.js is still skipped, and no dependency path is read.
  assert.deepEqual(view.reads, ['build/webpack.config.ts', 'src/generated/api.ts']);
  assert.deepEqual(sites(result.value), ['build/webpack.config.ts:2:1 optimize member webpack.optimize', 'src/generated/api.ts:2:1 optimize member webpack.optimize']);
  assert.equal(isScannedPath('build/webpack.config.ts'), false);
});
