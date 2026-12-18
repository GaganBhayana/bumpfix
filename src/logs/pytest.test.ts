import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_PYTEST_FAILURES,
  MAX_PYTEST_LOG_LENGTH,
  MAX_PYTEST_MESSAGE_LENGTH,
  parsePytestLog,
  type PytestFailure,
  type PytestLogOptions,
} from './pytest.ts';

function fixture(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/pytest/${name}`, import.meta.url), 'utf8');
}

function parse(text: string, options?: PytestLogOptions): PytestFailure[] {
  const result = parsePytestLog(text, options);
  if (!result.ok) throw new Error(result.error);
  assert.equal(result.value.truncated, false);
  return [...result.value.failures];
}

const row = (f: PytestFailure) => [f.kind, f.code, f.testFile, f.test, f.file, f.line];

function failures(blocks: string[][], summary: string[] = []): string {
  const lines = ['=================================== FAILURES ===================================', ...blocks.flat()];
  if (summary.length > 0) lines.push('=========================== short test summary info ============================', ...summary);
  return [...lines, '========================= 1 failed in 0.12s ========================='].join('\n');
}

test('reads a long-traceback run from GitHub Actions with colours and an -rA summary', () => {
  const found = parse(fixture('pytest-long-actions.txt'));
  assert.deepEqual(found.map(row), [
    ['suite', 'ModuleNotFoundError', 'tests/test_client.py', null, 'shop/client.py', 3],
    ['error', 'TypeError', 'tests/test_cart.py', 'test_checkout', 'tests/conftest.py', 9],
    ['error', 'TypeError', 'tests/test_auth.py', 'TestAuth::test_decode[expired::token-HS256]', 'shop/auth.py', 11],
    ['assertion', 'AssertionError', 'tests/test_cart.py', 'test_total', 'tests/test_cart.py', 14],
    ['error', 'AttributeError', 'tests/test_images.py', 'test_resize_thumbnail', 'shop/images.py', 22],
  ]);
  assert.ok(found.every((f) => f.tool === 'pytest'));
  assert.equal(found[0]!.message, "ModuleNotFoundError: No module named 'requests.packages'");
  assert.equal(found[1]!.message, "TypeError: Client.__init__() got an unexpected keyword argument 'proxies'");
  assert.equal(found[2]!.message, "TypeError: decode() got an unexpected keyword argument 'verify'");
  assert.equal(
    found[3]!.message,
    'assert 3.7 == 3.75\n +  where 3.7 = total()\n +    where total = <shop.cart.Cart object at 0x7f3a2c1d5e50>.total',
  );
  const numpy = found[4]!.message.split('\n');
  assert.equal(numpy[0], "AttributeError: module 'numpy' has no attribute 'float'.");
  assert.equal(numpy[3], '    https://numpy.org/devdocs/release/1.20.0-notes.html#deprecations', 'deeper E indentation is kept');
  assert.equal(numpy.length, 4, 'captured stdout after the block is not part of it');
});

test('reads a -q run with short tracebacks and CRLF line ends', () => {
  const found = parse(fixture('pytest-short-crlf.txt'));
  assert.deepEqual(found.map(row), [
    ['suite', 'pydantic.errors.PydanticImportError', 'tests/test_settings.py', null, 'app/settings.py', 1],
    ['suite', 'ImportError', 'tests/test_views.py', null, 'app/views.py', 5],
    ['error', 'TypeError', 'tests/test_schema.py', 'test_parse[list[int]-None]', 'app/schema.py', 12],
    ['assertion', 'Failed', 'tests/test_jobs.py', 'TestJobs::test_retry', 'tests/test_jobs.py', 14],
  ]);
  assert.equal(
    found[0]!.message,
    'pydantic.errors.PydanticImportError: `BaseSettings` has been moved to the `pydantic-settings` package. See https://docs.pydantic.dev/2.10/migration/#basesettings-has-moved-to-pydantic-settings for more details.\n\nFor further information visit https://errors.pydantic.dev/2.10/u/import-error',
    'the traceback message wins over the cut summary line',
  );
  assert.equal(
    found[1]!.message,
    "ImportError: cannot import name 'url_quote' from 'werkzeug.urls' (/builds/acme/app/.venv/lib/python3.12/site-packages/werkzeug/urls.py)",
  );
  assert.ok(found.every((f) => !f.message.includes('\r')));
});

test('reads a SyntaxError printed as a frame, source and caret in E lines (real pytest 9 output)', () => {
  const found = parse(fixture('pytest-syntax-ci.txt'));
  assert.deepEqual(found.map(row), [
    ['suite', 'SyntaxError', 'tests/test_libsyntax.py', null, 'shop/badsyntax.py', 1],
    ['suite', 'SyntaxError', 'tests/test_syntax.py', null, 'tests/test_syntax.py', 1],
    ['error', 'SyntaxError', 'tests/test_inner.py', 'test_lib', 'shop/badsyntax.py', 1],
  ]);
  assert.deepEqual(
    found.map((f) => f.message),
    ["SyntaxError: '(' was never closed", 'SyntaxError: invalid syntax', "SyntaxError: '(' was never closed"],
  );
});

test('keeps the import line as the location of a SyntaxError inside an installed package', () => {
  const log = failures([
    [
      '___________________________________ test_a ___________________________________',
      'tests/test_a.py:1: in <module>',
      '    import attrs',
      'E     File "/home/runner/work/shop/shop/.venv/lib/python3.8/site-packages/attrs/_make.py", line 40',
      'E       match kind:',
      'E             ^',
      'E   IndentationError: unexpected indent',
    ],
  ]);
  const [failure] = parse(log);
  assert.deepEqual([failure!.code, failure!.file, failure!.line, failure!.message], ['IndentationError', 'tests/test_a.py', 1, 'IndentationError: unexpected indent']);
});

test('reads upper-case continuation lines of a summary message as text, not outcomes', () => {
  const failures = parse(
    [
      '=========================== short test summary info ============================',
      'FAILED tests/test_db.py::test_query - psycopg.errors.UndefinedColumn: column "x" does not exist',
      'LINE 1: SELECT x FROM t',
      '               ^',
      'RERUN tests/test_db.py::test_query',
      'FAILED tests/test_http.py::test_get - requests.exceptions.HTTPError: 404 Client Error',
      'HTTP status 404 for url https://api.example.test/a',
      'SKIPPED [1] tests/test_http.py:9: needs network',
      'FLAKY tests/test_http.py::test_put',
      'FAILED tests/test_http.py::test_post - TypeError: bad',
      '3 failed, 1 skipped, 1 rerun in 0.41s',
    ].join('\n'),
  );
  assert.deepEqual(
    failures.map((f) => [f.test, f.message]),
    [
      ['test_query', 'psycopg.errors.UndefinedColumn: column "x" does not exist\nLINE 1: SELECT x FROM t\n               ^'],
      ['test_get', 'requests.exceptions.HTTPError: 404 Client Error\nHTTP status 404 for url https://api.example.test/a'],
      ['test_post', 'TypeError: bad'],
    ],
  );
});

test('keeps reading the short summary after a multi-line message (CI or -vv)', () => {
  const summary = [
    '=========================== short test summary info ============================',
    'XFAIL tests/test_a.py::test_old - reason one',
    'and its second line',
    "FAILED tests/test_a.py::test_settings - ImportError: `BaseSettings` has been moved.",
    '',
    'For further information visit https://errors.pydantic.dev/2.10/u/import-error',
    'FAILED tests/test_a.py::test_other - TypeError: x',
    'ERROR tests/test_b.py',
    '!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!',
  ];
  const quiet = parse([...summary, '2 failed, 1 xfailed, 1 error in 65.43s (0:01:05)', 'FAILED tests/after.py::test_x - not pytest'].join('\n'));
  assert.deepEqual(
    quiet.map((f) => [f.code, f.testFile, f.test, f.message]),
    [
      ['ImportError', 'tests/test_a.py', 'test_settings', 'ImportError: `BaseSettings` has been moved.\n\nFor further information visit https://errors.pydantic.dev/2.10/u/import-error'],
      ['TypeError', 'tests/test_a.py', 'test_other', 'TypeError: x'],
      ['Exception', 'tests/test_b.py', null, ''],
    ],
  );
  const full = parse([...summary, '=================== 2 failed, 1 xfailed, 1 error in 0.12s ===================='].join('\n'));
  assert.deepEqual(full, quiet);
  const syntax = parse(
    [
      '=========================== short test summary info ============================',
      'FAILED tests/test_a.py::test_lib -   File "/home/runner/work/shop/shop/shop/bad.py", line 3',
      '    x = (',
      '        ^',
      "SyntaxError: '(' was never closed",
      '1 failed in 0.10s',
    ].join('\n'),
  );
  assert.deepEqual(syntax.map(row), [['error', 'SyntaxError', 'tests/test_a.py', 'test_lib', 'shop/bad.py', 3]]);
  assert.equal(syntax[0]!.message, "SyntaxError: '(' was never closed");
});

test('builds failures from summary lines alone (--tb=no or a cut log)', () => {
  const log = [
    '=========================== short test summary info ============================',
    'FAILED tests/test_a.py::test_x[a - b] - assert 1 == 2',
    'FAILED tests/test_a.py::TestA::test_y[x::y] - AttributeError: module \'six.moves\' has no attribute \'urllib\'',
    'FAILED tests/test_a.py::test_z',
    'ERROR tests/test_b.py - ModuleNotFoundError: No module named \'distutils\'',
    'ERROR tests/test_c.py',
    'ERROR tests/test_b.py::test_db - RuntimeError: db down',
    'SKIPPED [1] tests/test_a.py:40: needs network',
    'XFAIL tests/test_a.py::test_old - known bug',
    '4 failed, 1 passed, 3 errors in 0.20s',
    'FAILED tests/after_the_run.py::test_not_a_summary - nope',
  ].join('\n');
  const found = parse(log);
  assert.deepEqual(found.map(row), [
    ['assertion', 'AssertionError', 'tests/test_a.py', 'test_x[a - b]', 'tests/test_a.py', null],
    ['error', 'AttributeError', 'tests/test_a.py', 'TestA::test_y[x::y]', 'tests/test_a.py', null],
    ['error', 'Exception', 'tests/test_a.py', 'test_z', 'tests/test_a.py', null],
    ['suite', 'ModuleNotFoundError', 'tests/test_b.py', null, 'tests/test_b.py', null],
    ['suite', 'Exception', 'tests/test_c.py', null, 'tests/test_c.py', null],
    ['error', 'RuntimeError', 'tests/test_b.py', 'test_db', 'tests/test_b.py', null],
  ]);
  assert.equal(found[0]!.message, 'assert 1 == 2');
  assert.equal(found[2]!.message, '');
});

test('reads setup, teardown, nested class, doctest and parametrized headers', () => {
  const log = [
    '==================================== ERRORS ====================================',
    '____________________ ERROR at teardown of TestA.TestB.test_c[1.5-a.b] ____________________',
    'tests/conftest.py:20: in db',
    '    session.close()',
    "E   AttributeError: 'Session' object has no attribute 'close_all'",
    '=================================== FAILURES ===================================',
    '_________________________ [doctest] shop.text.slugify _________________________',
    '057 >>> slugify("Hello World")',
    'Expected:',
    "    'hello-world'",
    'Got:',
    "    'hello_world'",
    '',
    '/home/runner/work/shop/shop/shop/text.py:57: DocTestFailure',
    '_ test_with_a_very_long_name_that_fills_the_terminal_width[case-with-a-long-id-0] _',
    'tests/test_long.py:3: in test_with_a_very_long_name_that_fills_the_terminal_width',
    '    go()',
    'E   KeyError',
    '=========================== short test summary info ============================',
    'ERROR tests/test_nested.py::TestA::TestB::test_c[1.5-a.b] - AttributeError: \'Session\' object has no attribute \'close_all\'',
    'FAILED shop/text.py::shop.text.slugify',
    '========================= 2 failed, 1 error in 0.12s =========================',
  ].join('\n');
  assert.deepEqual(parse(log).map(row), [
    ['error', 'AttributeError', 'tests/test_nested.py', 'TestA::TestB::test_c[1.5-a.b]', 'tests/conftest.py', 20],
    ['error', 'Exception', 'shop/text.py', 'shop.text.slugify', 'shop/text.py', 57],
    ['error', 'KeyError', 'tests/test_long.py', 'test_with_a_very_long_name_that_fills_the_terminal_width[case-with-a-long-id-0]', 'tests/test_long.py', 3],
  ]);
});

test('matches summary lines to blocks in order when two files share a test name', () => {
  const block = (name: string, file: string, error: string) => [`______ ${name} ______`, `${file}:2: in ${name}`, '    go()', `E   ${error}`];
  const log = failures(
    [block('test_a', 'tests/one/test_x.py', 'TypeError: one'), block('test_a', 'tests/two/test_x.py', 'TypeError: two')],
    ['FAILED tests/one/test_x.py::test_a - TypeError: one', 'FAILED tests/two/test_x.py::test_a - TypeError: two'],
  );
  assert.deepEqual(
    parse(log).map((f) => [f.testFile, f.message]),
    [
      ['tests/one/test_x.py', 'TypeError: one'],
      ['tests/two/test_x.py', 'TypeError: two'],
    ],
  );
});

test('keeps runs apart when one log holds two pytest sessions', () => {
  const run = (python: string, file: string) =>
    [
      '============================= test session starts ==============================',
      `platform linux -- Python ${python}, pytest-8.3.4, pluggy-1.5.0`,
      '=================================== FAILURES ===================================',
      '___________________________________ test_a ___________________________________',
      `${file}:2: in test_a`,
      '    go()',
      `E   TypeError: on ${python}`,
      '=========================== short test summary info ============================',
      `FAILED ${file}::test_a - TypeError: on ${python}`,
      '============================== 1 failed in 0.10s ===============================',
    ].join('\n');
  const found = parse(`${run('3.11.9', 'tests/test_a.py')}\n${run('3.13.1', 'tests/test_b.py')}`);
  assert.deepEqual(
    found.map((f) => [f.testFile, f.message]),
    [
      ['tests/test_a.py', 'TypeError: on 3.11.9'],
      ['tests/test_b.py', 'TypeError: on 3.13.1'],
    ],
  );
});

test('reads native tracebacks inside a pytest block and keeps the last exception of a chain', () => {
  const log = failures(
    [
      [
        '___________________________________ test_load ___________________________________',
        'Traceback (most recent call last):',
        '  File "/home/runner/work/shop/shop/shop/config.py", line 8, in load',
        '    return yaml.load(text)',
        "TypeError: load() missing 1 required positional argument: 'Loader'",
        '',
        'The above exception was the direct cause of the following exception:',
        '',
        'Traceback (most recent call last):',
        '  File "/home/runner/work/shop/shop/tests/test_config.py", line 5, in test_load',
        '    load_config("a.yml")',
        '  File "/home/runner/work/shop/shop/shop/config.py", line 10, in load_config',
        '    raise ConfigError("bad config") from err',
        'shop.errors.ConfigError: bad config',
        '  while reading a.yml',
      ],
    ],
    ['FAILED tests/test_config.py::test_load - shop.errors.ConfigError: bad config'],
  );
  const [failure] = parse(log);
  assert.deepEqual(row(failure!), ['error', 'shop.errors.ConfigError', 'tests/test_config.py', 'test_load', 'shop/config.py', 10]);
  assert.equal(failure!.message, 'shop.errors.ConfigError: bad config\n  while reading a.yml');
});

test('keeps the last E group of a chained exception in long tracebacks', () => {
  const log = failures([
    [
      '___________________________________ test_get ___________________________________',
      '',
      '>       return self._cache[key]',
      "E       KeyError: 'token'",
      '',
      'shop/cache.py:4: KeyError',
      '',
      'During handling of the above exception, another exception occurred:',
      '',
      '>       token = cache.get("token")',
      '',
      'tests/test_cache.py:7: ',
      '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ ',
      '',
      '>       return self.fetch(key, timeout=5)',
      "E       TypeError: fetch() got an unexpected keyword argument 'timeout'",
      '',
      'shop/cache.py:6: TypeError',
    ],
  ]);
  const [failure] = parse(log);
  assert.deepEqual(row(failure!), ['error', 'TypeError', 'shop/cache.py', 'test_get', 'shop/cache.py', 6]);
  assert.equal(failure!.message, "TypeError: fetch() got an unexpected keyword argument 'timeout'");
});

test('reads an ImportError while loading conftest', () => {
  const log = [
    "2026-12-18T05:01:10.0000000Z ImportError while loading conftest '/home/runner/work/shop/shop/tests/conftest.py'.",
    '2026-12-18T05:01:10.0000001Z tests/conftest.py:3: in <module>',
    '2026-12-18T05:01:10.0000002Z     from shop.db import Session',
    '2026-12-18T05:01:10.0000003Z shop/db.py:4: in <module>',
    '2026-12-18T05:01:10.0000004Z     from sqlalchemy.ext.declarative import declarative_base',
    "2026-12-18T05:01:10.0000005Z E   ImportError: cannot import name 'declarative_base' from 'sqlalchemy.ext.declarative' (/home/runner/work/shop/shop/.venv/lib/python3.12/site-packages/sqlalchemy/ext/declarative/__init__.py)",
    '2026-12-18T05:01:10.0000006Z ##[error]Process completed with exit code 4.',
  ].join('\r\n');
  const [failure, ...rest] = parse(log);
  assert.deepEqual(rest, []);
  assert.deepEqual(row(failure!), ['suite', 'ImportError', 'tests/conftest.py', null, 'shop/db.py', 4]);
  assert.match(failure!.message, /^ImportError: cannot import name 'declarative_base' from 'sqlalchemy\.ext\.declarative' \(/);
});

test('reads plain Python tracebacks outside pytest, keeping the last of a chain', () => {
  const log = [
    'Run python -c "import shop.app"',
    'Traceback (most recent call last):',
    '  File "<string>", line 1, in <module>',
    '  File "/home/runner/work/shop/shop/shop/app.py", line 2, in <module>',
    '    from flask.json import JSONEncoder',
    "ImportError: cannot import name 'JSONEncoder' from 'flask.json' (/opt/hostedtoolcache/Python/3.12.8/x64/lib/python3.12/site-packages/flask/json/__init__.py)",
    'Error: Process completed with exit code 1.',
    'Run python manage.py check',
    'Traceback (most recent call last):',
    '  File "/home/runner/work/shop/shop/manage.py", line 9, in main',
    '    from django.core.management import execute_from_command_line',
    "ModuleNotFoundError: No module named 'django'",
    '',
    'The above exception was the direct cause of the following exception:',
    '',
    'Traceback (most recent call last):',
    '  File "/home/runner/work/shop/shop/manage.py", line 22, in <module>',
    '    main()',
    '  File "/home/runner/work/shop/shop/manage.py", line 11, in main',
    '    raise ImportError(',
    "ImportError: Couldn't import Django. Are you sure it's installed?",
    '',
    'Error: Process completed with exit code 1.',
  ].join('\n');
  const found = parse(log);
  assert.deepEqual(
    found.map((f) => [f.tool, f.kind, f.code, f.testFile, f.test, f.file, f.line, f.message]),
    [
      [
        'python', 'error', 'ImportError', null, null, 'shop/app.py', 2,
        "ImportError: cannot import name 'JSONEncoder' from 'flask.json' (/opt/hostedtoolcache/Python/3.12.8/x64/lib/python3.12/site-packages/flask/json/__init__.py)",
      ],
      ['python', 'error', 'ImportError', null, null, 'manage.py', 11, "ImportError: Couldn't import Django. Are you sure it's installed?"],
    ],
  );
});

test('skips frames outside the repository and makes paths repo-relative', () => {
  const where = (frames: string[], options?: PytestLogOptions) => {
    const log = failures([['______ test_a ______', ...frames, 'E   TypeError: x']], ['FAILED tests/test_a.py::test_a - TypeError: x']);
    return parse(log, options).map((f) => [f.file, f.line]);
  };
  assert.deepEqual(
    where([
      'tests/test_a.py:3: in test_a',
      '    go()',
      '../../../../opt/hostedtoolcache/Python/3.12.8/x64/lib/python3.12/json/__init__.py:346: in loads',
      '<frozen importlib._bootstrap>:1387: in _gcd_import',
      '/usr/lib/python3/dist-packages/yaml/__init__.py:79: in load',
      '.tox/py312/lib/python3.12/site-packages/attr/_make.py:9: in wrap',
    ]),
    [['tests/test_a.py', 3]],
  );
  assert.deepEqual(where(['D:\\a\\shop\\shop\\tests\\test_a.py:3: in test_a', 'C:\\hostedtoolcache\\windows\\Python\\3.12.8\\x64\\Lib\\json\\decoder.py:9: in decode']), [
    ['tests\\test_a.py', 3],
  ]);
  assert.deepEqual(where(['/srv/app/tests/test_a.py:3: in test_a'], { rootDir: '/srv/app' }), [['tests/test_a.py', 3]]);
  assert.deepEqual(where(['tests/my dir/test_a.py:3: in test_a']), [['tests/my dir/test_a.py', 3]]);
  assert.deepEqual(where(['.venv/lib/python3.12/site-packages/x/y.py:3: in f']), [['tests/test_a.py', null]], 'no repo frame: the test file');
});

test('does not read source, locals or captured output as frames or messages', () => {
  const log = failures([
    [
      '___________________________________ test_a ___________________________________',
      '',
      "path = 'tests/data.py:3: in fake', note = 'x:1: TypeError'",
      '',
      '    def test_a(path, note):',
      '>       assert load(path) == "a.py:9: in f"',
      "E       AssertionError: assert 'b' == 'a.py:9: in f'",
      '',
      'tests/test_a.py:5: AssertionError',
      '---------------------------- Captured stderr call -----------------------------',
      'shop/fake.py:1: in fake',
      'E   ValueError: printed, not raised',
      'Traceback (most recent call last):',
      '  File "shop/other.py", line 2, in f',
      'OSError: logged',
    ],
  ]);
  const [failure] = parse(log);
  assert.deepEqual([failure!.code, failure!.file, failure!.line], ['AssertionError', 'tests/test_a.py', 5]);
  assert.equal(failure!.message, "AssertionError: assert 'b' == 'a.py:9: in f'");
});

test('ignores PASSES, warnings and lines outside any block', () => {
  const log = [
    '..F',
    'tests/test_a.py:3: in test_a',
    "E   TypeError: before any section",
    '=============================== warnings summary ===============================',
    'tests/test_a.py:5: DeprecationWarning: datetime.utcnow() is deprecated',
    '==================================== PASSES ====================================',
    '___________________________________ test_ok ___________________________________',
    'E   RuntimeError: captured, test passed',
    '-- Docs: https://docs.pytest.org/en/stable/how-to/capture-warnings.html',
    '========================= 1 passed, 1 warning in 0.10s =========================',
  ].join('\n');
  assert.deepEqual(parse(log), []);
});

test('never throws on empty, binary or hostile input', () => {
  assert.deepEqual(parse(''), []);
  assert.deepEqual(parse('\u0000\uFFFF\uD800 ___ E Traceback ::[ - '.repeat(100)), []);
  assert.deepEqual(parsePytestLog(42 as unknown as string), { ok: false, error: 'the log must be a string' });
  assert.equal(parsePytestLog('x'.repeat(MAX_PYTEST_LOG_LENGTH + 1)).ok, false);
  const start = performance.now();
  const hostile = [
    '= FAILURES =',
    '_ ' + 'a'.repeat(100_000) + ' _',
    'a:1:'.repeat(20_000),
    'x: ' + 'in a'.repeat(30_000),
    'a.py' + ':1: in f'.repeat(10_000),
    '  File "' + '", line 1'.repeat(10_000),
    'E' + ' '.repeat(100_000) + 'x',
    ' _'.repeat(50_000),
    '= ' + '='.repeat(100_000) + 'x',
    '= short test summary info =',
    'FAILED ' + '[ - '.repeat(25_000),
    'FAILED ' + '::'.repeat(50_000),
    'Traceback (most recent call last):',
    'a.lib/python3'.repeat(10_000) + ':1:',
  ].join('\n');
  const result = parsePytestLog(hostile.repeat(5));
  assert.ok(result.ok);
  assert.ok(performance.now() - start < 2000, `took ${performance.now() - start} ms`);
});

test('caps long messages and the number of failures', () => {
  const big = ['______ test_a ______', 'tests/test_a.py:1: in test_a', ...Array.from({ length: 2000 }, (_, i) => `E   line ${i}`)];
  const [failure] = parse(failures([big]));
  assert.equal(failure!.message.length, MAX_PYTEST_MESSAGE_LENGTH);
  assert.ok(failure!.message.endsWith('…'));

  const many = Array.from({ length: MAX_PYTEST_FAILURES + 5 }, (_, i) => [`______ test_${i} ______`, `E   TypeError: ${i}`]);
  const capped = parsePytestLog(failures(many));
  assert.ok(capped.ok);
  assert.equal(capped.value.failures.length, MAX_PYTEST_FAILURES);
  assert.equal(capped.value.truncated, true);

  const exact = Array.from({ length: MAX_PYTEST_FAILURES }, (_, i) => `FAILED tests/test_a.py::test_${i} - TypeError: ${i}`);
  const matched = parsePytestLog(failures(many.slice(0, MAX_PYTEST_FAILURES), exact));
  assert.ok(matched.ok);
  assert.equal(matched.value.failures.length, MAX_PYTEST_FAILURES);
  assert.equal(matched.value.truncated, false, 'summary lines that match blocks add no failures');
  assert.equal(matched.value.failures[999]!.testFile, 'tests/test_a.py');
});
