import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  diffPyprojectToml,
  diffPythonRequirements,
  diffRequirementsTxt,
  lowestPythonVersion,
  normalizePackageName,
  parsePyprojectDependencies,
  parseRequirement,
  parseRequirementsTxt,
  type PythonDependencyChange,
  type PythonManifest,
} from './python.ts';

function parsed(text: string): PythonManifest {
  const result = parseRequirementsTxt(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function diffReq(before: string | undefined, after: string | undefined): PythonDependencyChange[] {
  const result = diffRequirementsTxt(before, after);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** `name|spec|extras|marker` for each requirement, to keep the table compact. */
const summary = (text: string): string[] =>
  parsed(text).requirements.map((r) => [r.name, r.spec, r.extras.join(','), r.marker ?? ''].join('|'));

test('parses requirement lines', () => {
  const cases: [line: string, expected: string[]][] = [
    ['requests==2.31.0', ['requests|==2.31.0||']],
    ['Django >= 4.2 , < 5', ['Django|>=4.2,<5||']],
    ['numpy~=1.26.0', ['numpy|~=1.26.0||']],
    ['legacy===1.0-custom', ['legacy|===1.0-custom||']],
    ['pkg==1.2.*', ['pkg|==1.2.*||']],
    ['pkg!=1.3.*,>=1.0', ['pkg|!=1.3.*,>=1.0||']],
    ['pkg>1.0', ['pkg|>1.0||']],
    ['pkg<=2', ['pkg|<=2||']],
    ['pkg (>=1.0)', ['pkg|>=1.0||']],
    ['bare-name', ['bare-name|||']],
    ['requests[Socks, security]>=2.0', ['requests|>=2.0|security,socks|']],
    ['requests[]==2.0', ['requests|==2.0||']],
    ['tomli>=2.0; python_version < "3.11"', ['tomli|>=2.0||python_version < "3.11"']],
    ['uvicorn[standard]==0.30.0 ; sys_platform != "win32"', ['uvicorn|==0.30.0|standard|sys_platform != "win32"']],
    ['flask==3.0.0  # web framework', ['flask|==3.0.0||']],
    ['# a full-line comment', []],
    ['   ', []],
    ['pkg==1.0 --hash=sha256:abc --hash=sha256:def', ['pkg|==1.0||']],
    ['pkg==1.0 \\\n    --hash=sha256:abc \\\n    --hash=sha256:def', ['pkg|==1.0||']],
    ['pkg>=1.0,\\\n<2.0', ['pkg|>=1.0,<2.0||']],
    ['a==1\r\nb==2\r\n', ['a|==1||', 'b|==2||']],
    ['\uFEFFa==1', ['a|==1||']],
    ['pip @ https://example.com/pip-24.0.zip#sha1=da39a3ee', ['pip|@ https://example.com/pip-24.0.zip#sha1=da39a3ee||']],
    ['pkg @ file:///opt/pkg ; os_name == "posix"', ['pkg|@ file:///opt/pkg||os_name == "posix"']],
    ['-r base.txt\n-c constraints.txt\n-e .\n--index-url https://example.com/simple\nok==1', ['ok|==1||']],
    ['https://example.com/pkg.whl\n./local/dir\npkg-1.0-py3-none-any.whl', []],
    ['pkg-1.0.tar.bz2\npkg-1.0.tar.xz\nsrc.tar\nPKG-1.0.TBZ', []],
    ['pkg@https://example.com/pkg-1.0-py3-none-any.whl', ['pkg|@ https://example.com/pkg-1.0-py3-none-any.whl||']],
    ['pkg[cli]@ https://example.com/pkg.tar.gz ; os_name == "nt"', ['pkg|@ https://example.com/pkg.tar.gz|cli|os_name == "nt"']],
    ['requ\\\nests==1', ['requests|==1||']],
    ['pkg >= 1.0 , != 1.3.* , < 2', ['pkg|>=1.0,!=1.3.*,<2||']],
    ['pkg ( == 1.0+local )', ['pkg|==1.0+local||']],
    ['pkg==1.0\npkg==2.0', ['pkg|==1.0||']],
    ['pkg==1.0; python_version < "3.9"\npkg==2.0; python_version >= "3.9"', ['pkg|==1.0||python_version < "3.9"', 'pkg|==2.0||python_version >= "3.9"']],
  ];
  for (const [text, expected] of cases) assert.deepEqual(summary(text), expected, JSON.stringify(text));
});

test('reports skipped lines with their line numbers and reasons', () => {
  const manifest = parsed('ok==1\n-r base.txt\npkg=1.0\n./dir\npkg[bad name]==1\nOk == 1\nx==1;\nx==1.*.2');
  assert.deepEqual(manifest.requirements.map((r) => `${r.line}:${r.name}`), ['1:ok']);
  assert.deepEqual(
    manifest.skipped.map((s) => `${s.line}:${s.reason.split(' in ')[0]}`),
    [
      '2:unsupported option "-r"',
      '3:invalid version specifier',
      '4:URL or path without a package name',
      '5:invalid extras',
      '6:duplicate requirement',
      '7:empty marker',
      '8:invalid version specifier',
    ],
  );
  const long = parsed(`pkg==1.0 ; extra == "${'x'.repeat(2000)}"`);
  assert.equal(long.skipped[0]?.text.length, 81, 'skipped text is cut');
});

test('skips specifiers that pip rejects', () => {
  const invalid = [
    'pkg = = 1',
    'pkg==1 .0',
    'pkg~=1',
    'pkg~=1.0.*',
    'pkg>=1.0+local',
    'pkg==1.0+local.*',
    'pkg==1.0rc1.*',
    'pkg==latest',
    'pkg>=1.0,',
    'pkg===1.*',
  ];
  for (const line of invalid) {
    const manifest = parsed(line);
    assert.deepEqual(manifest.requirements, [], line);
    assert.match(manifest.skipped[0]?.reason ?? '', /^invalid version specifier/, line);
  }
  assert.equal(parseRequirement('pkg~=1.4').ok, true, '~= with two segments is fine');
  assert.equal(parseRequirement('pkg===weird-build').ok, true, '=== takes an arbitrary string');
});

test('continuation lines report the first line number', () => {
  const manifest = parsed('# header\nfirst==1 \\\n  --hash=sha256:aa\nsecond==2');
  assert.deepEqual(manifest.requirements.map((r) => `${r.name}@${r.line}`), ['first@2', 'second@4']);
});

test('normalizes names per PEP 503 and parses single requirements', () => {
  assert.equal(normalizePackageName('Zope.Interface__Extra--x'), 'zope-interface-extra-x');
  const req = parseRequirement('Foo_Bar[x]>=1');
  assert.ok(req.ok);
  assert.equal(req.value.name, 'Foo_Bar');
  assert.equal(parseRequirement('').ok, false);
  assert.equal(parseRequirement('pkg @ ').ok, false);
});

test('lowestPythonVersion takes the pin or the highest lower bound', () => {
  const cases: [spec: string, expected: string | undefined][] = [
    ['==2.1', '2.1'],
    ['>=2.1,<3', '2.1'],
    ['~=1.4.2', '1.4.2'],
    ['==1.2.*', '1.2'],
    ['>=1.0,>1.5', '1.5'],
    ['>=1.0,==1.2', '1.2'],
    ['===1.0', '1.0'],
    ['<2', undefined],
    ['!=1.5', undefined],
    ['', undefined],
    ['===weird-build', undefined],
    ['@ https://example.com/x.whl', undefined],
  ];
  for (const [spec, expected] of cases) assert.equal(lowestPythonVersion(spec), expected, spec);
});

test('classifies each kind of spec change', () => {
  const cases: [from: string, to: string, kind: PythonDependencyChange['kind']][] = [
    ['pkg==1.4.2', 'pkg==2.0.0', 'major'],
    ['pkg==1.4.2', 'pkg==1.5', 'minor'],
    ['pkg==1.4.2', 'pkg==1.4.3', 'patch'],
    ['pkg==2.0', 'pkg==2.0.post1', 'patch'],
    ['pkg==2.0rc1', 'pkg==2.0', 'prerelease'],
    ['pkg~=1.26.0', 'pkg~=1.27.0', 'minor'],
    ['pkg>=1.0,<2', 'pkg>=1.2,<2', 'minor'],
    ['pkg==1.2.*', 'pkg==1.3.*', 'minor'],
    ['pkg==1!1.0', 'pkg==2!1.0', 'major'],
    ['pkg==2.0', 'pkg==1.9', 'downgrade'],
    ['pkg>=1.0,<2', 'pkg>=1.0,<3', 'range'],
    ['pkg==1.0', 'pkg~=1.0', 'range'],
    ['pkg==1.0', 'pkg', 'range'],
    ['pkg<2', 'pkg<3', 'range'],
    ['pkg==1.0', 'pkg[extra]==1.0', 'range'],
    ['pkg===foo', 'pkg===bar', 'unknown'],
    ['pkg==1.0', 'pkg @ https://example.com/pkg-2.0.whl', 'unknown'],
  ];
  for (const [from, to, kind] of cases) {
    const [change, ...rest] = diffReq(from, to);
    assert.equal(change?.kind, kind, `${from} -> ${to}`);
    assert.equal(rest.length, 0);
  }
});

test('reports changes with specs, versions, marker and extras', () => {
  const before = 'requests[socks]==2.31.0\nold==1.0\ntomli>=2.0 ; python_version < "3.11"\nsame==1.0';
  const after = 'Requests[socks] == 2.32.0\ntomli>=2.1 ; python_version<"3.11"\nsame == 1.0\nfresh>=3';
  assert.deepEqual(diffReq(before, after), [
    { name: 'fresh', section: 'requirements', from: null, to: '>=3', kind: 'added', toVersion: '3' },
    { name: 'old', section: 'requirements', from: '==1.0', to: null, kind: 'removed', fromVersion: '1.0' },
    {
      name: 'Requests',
      section: 'requirements',
      from: '==2.31.0',
      to: '==2.32.0',
      kind: 'minor',
      fromVersion: '2.31.0',
      toVersion: '2.32.0',
      extras: ['socks'],
    },
    {
      name: 'tomli',
      section: 'requirements',
      from: '>=2.0',
      to: '>=2.1',
      kind: 'minor',
      fromVersion: '2.0',
      toVersion: '2.1',
      marker: 'python_version<"3.11"',
    },
  ]);
});

test('the same package under different markers is a separate dependency', () => {
  const split = diffReq('numpy==1.26.4', 'numpy==1.26.4; python_version < "3.12"\nnumpy==2.0.0; python_version >= "3.12"');
  assert.deepEqual(
    split.map((c) => `${c.kind}:${c.marker ?? '-'}`),
    ['removed:-', 'added:python_version < "3.12"', 'added:python_version >= "3.12"'],
  );
  const bumped = diffReq("numpy==1.26.4; python_version >= '3.12'", 'numpy==2.0.0 ; python_version>="3.12"');
  assert.deepEqual(bumped.map((c) => c.kind), ['major'], 'marker spacing and quote style do not matter');
});

test('diffRequirementsTxt handles missing files and names the section', () => {
  assert.deepEqual(diffReq(undefined, 'a==1').map((c) => c.kind), ['added']);
  assert.deepEqual(diffReq('a==1', undefined).map((c) => c.kind), ['removed']);
  assert.deepEqual(diffReq('a==1\n-r other.txt', 'a == 1 # pinned\n-r more.txt'), []);
  const named = diffRequirementsTxt('a==1', 'a==2', 'requirements-dev.txt');
  assert.ok(named.ok && named.value[0]?.section === 'requirements-dev.txt');
  const huge = diffRequirementsTxt('a==1', 'x'.repeat(2 * 1024 * 1024 + 1));
  assert.deepEqual(huge, { ok: false, error: 'new requirements file is longer than 2097152 characters' });
});

const pyproject = (dependencies: string, extra = ''): string =>
  `[build-system]\nrequires = ["hatchling"]\n\n[project]\nname = "demo"\ndescription = """\n[not-a-table]\n"""\n${dependencies}\n${extra}`;

const pyDeps = (text: string): string[] => {
  const result = parsePyprojectDependencies(text);
  if (!result.ok) throw new Error(result.error);
  return result.value.requirements.map((r) => `${r.line}:${r.name}|${r.spec}|${r.marker ?? ''}`);
};

test('reads [project] dependencies from pyproject.toml', () => {
  const cases: [text: string, expected: string[]][] = [
    [pyproject('dependencies = ["httpx>=0.27", \'rich==13.7.1\']'), ['9:httpx|>=0.27|', '9:rich|==13.7.1|']],
    [
      pyproject('dependencies = [\n  # pinned for now\n  "httpx>=0.27",  # inline\n  "tomli>=2; python_version < \\"3.11\\"",\n]'),
      ['11:httpx|>=0.27|', '12:tomli|>=2|python_version < "3.11"'],
    ],
    [pyproject('dependencies = []'), []],
    [pyproject('"dependencies" = ["a==1"]'), ['9:a|==1|']],
    [pyproject('version = "1"', '\n[tool.other]\ndependencies = ["ignored==1"]'), []],
    [pyproject('dependencies = ["a==1"]', '\n[project.optional-dependencies]\ndev = ["pytest"]\n[[tool.x]]\ndependencies = ["b"]'), ['9:a|==1|']],
    ['[tool.poetry.dependencies]\npython = "^3.11"', []],
    [`\uFEFF[project]\r\ndependencies = [\r\n  "a==1",\r\n]\r\n`, ['3:a|==1|']],
    [pyproject('dependencies = ["\\u0061==1"]'), ['9:a|==1|']],
  ];
  for (const [text, expected] of cases) assert.deepEqual(pyDeps(text), expected, text);
});

test('rejects malformed pyproject.toml with a line number', () => {
  const cases: [text: string, error: RegExp][] = [
    [pyproject('dependencies = ["a==1"'), /line 9: unclosed dependencies array/],
    [pyproject('dependencies = ["a==1" "b"]'), /line 9: expected "," or "\]"/],
    [pyproject('dependencies = ["a==1]'), /line 9: unterminated string/],
    [pyproject('dependencies = [1]'), /items must be strings/],
    [pyproject('dependencies = "a==1"'), /dependencies is not an array/],
    [pyproject('dependencies = ["\\q"]'), /invalid escape/],
    [pyproject('dependencies = ["""a"""]'), /multi-line strings are not supported/],
    [pyproject('dependencies = []\ndependencies = []'), /line 10: duplicate dependencies key/],
    [pyproject('', '[project]\n'), /duplicate \[project\] table/],
  ];
  for (const [text, error] of cases) {
    const result = parsePyprojectDependencies(text);
    assert.equal(result.ok, false, text);
    if (!result.ok) assert.match(result.error, error, text);
  }
  const diff = diffPyprojectToml(pyproject('dependencies = ['), pyproject('dependencies = []'));
  assert.equal(diff.ok, false);
  if (!diff.ok) assert.match(diff.error, /^old pyproject\.toml line 9/);
});

test('diffPyprojectToml reports project.dependencies changes and skips bad items', () => {
  const before = pyproject('dependencies = ["httpx>=0.27", "rich==13.7.1"]');
  const after = pyproject('dependencies = [\n  "httpx>=0.28",\n  "rich==13.7.1",\n  "not valid!!",\n]');
  const result = diffPyprojectToml(before, after);
  assert.ok(result.ok);
  assert.deepEqual(result.value.map((c) => `${c.section}:${c.name}:${c.kind}`), ['project.dependencies:httpx:minor']);
  const skipped = parsePyprojectDependencies(after);
  assert.ok(skipped.ok);
  assert.deepEqual(skipped.value.skipped.map((s) => s.line), [12]);
  const created = diffPyprojectToml(undefined, before);
  assert.ok(created.ok && created.value.every((c) => c.kind === 'added'));
});

test('diffPythonRequirements works on parsed lists', () => {
  const old = parsed('a==1').requirements;
  const next = parsed('A==2').requirements;
  assert.deepEqual(diffPythonRequirements(old, next, 'requirements.in').map((c) => `${c.name}:${c.kind}:${c.section}`), ['A:major:requirements.in']);
});

test('stays fast on hostile input', () => {
  const started = performance.now();
  parsed(`${'a'.repeat(100_000)}!\n${'['.repeat(100_000)}\n${'#'.repeat(100_000)}\n${'pkg==1 \\\n'.repeat(20_000)}`);
  parsePyprojectDependencies(`[project]\ndependencies = [${'"a",'.repeat(50_000)}`);
  parsePyprojectDependencies(`${'[ '.repeat(100_000)}\n${'"""\n'.repeat(10_000)}`);
  assert.ok(performance.now() - started < 2000, 'parsing is linear');
});
