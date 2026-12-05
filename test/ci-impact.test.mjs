import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { planCi } from '../ci/run-ci.mjs'
import { readPrPaths } from '../ci/pr-paths.mjs'

const baseline = 'test/fixtures/apple-silicon-baseline.json'
const generated = 'src/visualizer/'
const root = new URL('../test/', import.meta.url)
const tests = (await readdir(root)).filter(file => file.endsWith('.test.mjs')).sort().map(file => `test/${file}`)
const node22 = '22.23.4', node26 = '26'
const inventory = (...paths) => JSON.stringify({ producer: 'openrig-topology-assets-v1', files: paths.map(path => ({ path })) })
const core = (...names) => names.map(name => `test/${name}.test.mjs`).sort()
const nx = (testNames, targets) => ({ status: 'selected', version: '24.1.1', tests: core('language', ...testNames),
  targets: ['check-language', ...targets] })
const docsPick = nx(['intel-mac', 'stage'], ['check-intel-baseline', 'check-package', 'check-shipped-docs'])
const uiPick = nx(['intel-mac', 'stage', 'topology', 'topology-client', 'topology-view'],
  ['check-intel-baseline', 'check-orca-live', 'check-package', 'check-topology-client', 'check-visualizer'])

async function fixture(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'openrig-pr-impact-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
  async function put(file, bytes) {
    const destination = path.join(cwd, file)
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, bytes)
  }
  function commit() {
    git('add', '-A'); git('commit', '-qm', 'fixture')
    return git('rev-parse', 'HEAD').trim()
  }
  git('init', '-q', '-b', 'base')
  for (const [key, value] of Object.entries({ 'user.name': 'CI fixture', 'user.email': 'ci@example.invalid',
    'core.hooksPath': '/dev/null', 'commit.gpgsign': 'false' })) git('config', key, value)
  await put('README.md', 'baseline docs\n'); await put('docs/CI.md', 'ci docs\n')
  await put('src/plugin.css', 'old CSS\n'); await put('src/refresh-loop.mjs', 'old refresh\n')
  await put(baseline, JSON.stringify({ files: { 'README.md': 'a'.repeat(64), 'src/plugin.css': 'b'.repeat(64) } }))
  await put(`${generated}assets.json`, inventory('old chunk.mjs')); await put(`${generated}old chunk.mjs`, 'generated\n')
  const base = commit()
  const remove = file => rm(path.join(cwd, file))
  const move = (from, to) => rename(path.join(cwd, from), path.join(cwd, to))
  function options({ head = git('rev-parse', 'HEAD').trim(), checkout = head, version = node22, mode = '', overrides = {},
    affected = async () => docsPick } = {}) {
    return { cwd, checkout, tests, version, suite: 'orca', rigTarget: 'supported', installTmux: true, affected, metadata: {
      OPENRIG_CI_EVENT: 'pull_request', OPENRIG_CI_PR_BASE: base, OPENRIG_CI_PR_HEAD: head,
      OPENRIG_CI_CHECKOUT: checkout, OPENRIG_CI_PR_MODE: mode, ...overrides,
    } }
  }
  return { cwd, base, git, put, remove, move, commit, options }
}

test('Nx docs selection applies by default; observe keeps the full plan', async t => {
  const f = await fixture(t)
  await f.put('README.md', 'new readme'); await f.put('docs/CI.md', 'more docs')
  const head = f.commit()
  const observed = await planCi(f.options({ mode: 'observe' }))
  assert.equal(observed.method, 'nx')
  assert.equal(observed.mode, 'observe')
  assert.equal(observed.fallbackReason, null)
  assert.deepEqual(observed.comparison, { base: f.base, head, checkout: head, expectedCheckout: head,
    mergeBase: f.base, ranges: [{ from: f.base, to: head }] })
  assert.deepEqual(observed.selected.tests, core('intel-mac', 'language', 'stage'))
  assert.deepEqual(observed.selected.steps, ['source-secrets', 'dependencies', 'core-tests', 'orca-version', 'stage', 'inspect', 'tracked-clean'])
  assert.deepEqual(observed.executed.tests, tests)
  assert.ok(observed.executed.steps.includes('sandbox'))
  assert.ok(observed.omitted.steps.includes('sandbox'))
  assert.ok(observed.omitted.tests.includes('test/runtime.test.mjs'))
  const applied = await planCi(f.options())
  assert.equal(applied.mode, 'apply')
  assert.deepEqual(applied.executed, observed.selected)
  const rolling = await planCi(f.options({ version: node26 }))
  assert.deepEqual(rolling.executed.tests, observed.selected.tests)
  assert.ok(rolling.executed.steps.includes('stage'))
  assert.ok(!rolling.executed.steps.includes('orca-version'))
})

test('UI and generated-asset edits retain typecheck and live on Node 22, with affected core tests on both lanes', async t => {
  const f = await fixture(t)
  await f.put('src/plugin.css', 'new CSS\n'); f.commit()
  await f.move(`${generated}old chunk.mjs`, `${generated}new chunk.mjs`)
  await f.put(`${generated}assets.json`, inventory('new chunk.mjs'))
  const head = f.commit()
  const affected = async () => uiPick
  const pinned = await planCi(f.options({ affected }))
  assert.equal(pinned.fallbackReason, null)
  assert.deepEqual(pinned.paths, ['src/plugin.css', 'src/visualizer/assets.json', 'src/visualizer/new chunk.mjs', 'src/visualizer/old chunk.mjs'])
  assert.deepEqual(pinned.comparison.ranges, [{ from: f.base, to: head }])
  assert.deepEqual(pinned.executed.tests, core('intel-mac', 'language', 'stage', 'topology', 'topology-client', 'topology-view'))
  for (const step of ['tmux-install', 'tmux-preflight', 'typecheck', 'plugin-worker-tests', 'stage', 'sandbox']) assert.ok(pinned.executed.steps.includes(step))
  assert.ok(!pinned.executed.steps.includes('plugin-tests'))
  const observed = await planCi(f.options({ mode: 'observe', affected }))
  assert.ok(observed.executed.steps.includes('plugin-tests'))
  assert.ok(!observed.executed.steps.includes('plugin-worker-tests'))
  const rolling = await planCi(f.options({ version: node26, affected }))
  assert.deepEqual(rolling.executed.tests, pinned.executed.tests)
  assert.deepEqual(rolling.executed.steps, ['source-secrets', 'dependencies', 'core-tests', 'tracked-clean'])
})

test('mixed changes take the union of UI, packaging, direct imports and transitive fixture consumers', async t => {
  const f = await fixture(t)
  await f.put('docs/CI.md', 'edited'); await f.put('src/refresh-loop.mjs', 'changed refresh')
  await f.put('test/refresh-clock.mjs', 'clock fixture')
  await f.put(baseline, JSON.stringify({ files: { 'src/plugin.css': 'c'.repeat(64) } }))
  f.commit()
  const affected = async ({ paths }) => {
    assert.deepEqual(paths, ['docs/CI.md', 'src/refresh-loop.mjs', baseline, 'test/refresh-clock.mjs'])
    return nx(['auto-refresh', 'intel-mac', 'plugin-state', 'refresh-loop', 'secrets', 'stage', 'topology', 'topology-client', 'topology-view'],
      [...new Set([...docsPick.targets.slice(1), ...uiPick.targets.slice(1), 'check-refresh', 'check-plugin-state',
        'check-refresh-loop', 'check-baseline-fixture'])])
  }
  const rolling = await planCi(f.options({ version: node26, affected }))
  assert.equal(rolling.fallbackReason, null)
  assert.deepEqual(rolling.executed.tests, core('auto-refresh', 'intel-mac', 'language', 'plugin-state', 'refresh-loop', 'secrets', 'stage', 'topology', 'topology-client', 'topology-view'))
  assert.deepEqual(rolling.executed.steps, ['source-secrets', 'dependencies', 'core-tests', 'stage', 'tracked-clean'])
})

test('runtime, shared inputs, both lockfiles and CI changes override a narrow plan on both lanes', async t => {
  const f = await fixture(t)
  for (const file of ['src/runtime.mjs', 'src/worker.ts', 'src/protocol.ts', 'src/examples.mjs', 'src/pods.mjs',
    'package-lock.json', 'managed-runtime/package-lock.json', 'package.json', 'managed-runtime/package.json',
    'orca-plugin.json', '.circleci/config.yml', 'ci/pr-paths.mjs', 'ci/nx/nx.json', 'test/ci-nx.test.mjs']) {
    f.git('reset', '--hard', f.base)
    await f.put('src/plugin.css', 'new CSS'); await f.put(file, 'changed'); f.commit()
    for (const version of [node22, node26]) {
      const result = await planCi(f.options({ version, affected: () => assert.fail('A full-validation path must not install Nx') }))
      assert.equal(result.fallbackReason, 'full-validation-path', file)
      assert.deepEqual(result.details, [file])
      assert.deepEqual(result.executed.tests, tests)
      assert.ok(result.executed.steps.includes('sandbox'))
    }
  }
})

test('deletions and both sides of a rename contribute dependency and full-run rules', async t => {
  const f = await fixture(t)
  await f.remove('docs/CI.md')
  await f.move('README.md', 'SECURITY.md')
  f.commit()
  const docs = await planCi(f.options())
  assert.equal(docs.fallbackReason, null)
  assert.deepEqual(docs.paths, ['README.md', 'SECURITY.md', 'docs/CI.md'])
  assert.ok(docs.selected.tests.includes('test/intel-mac.test.mjs'))
  await f.put('src/example-story.mjs', 'shared file'); f.commit()
  await f.move('src/example-story.mjs', 'SPEC.md'); f.commit()
  const renamed = await planCi(f.options({ overrides: { OPENRIG_CI_PR_BASE: f.git('rev-parse', 'HEAD^').trim() } }))
  assert.deepEqual(renamed.paths, ['SPEC.md', 'src/example-story.mjs'])
  assert.equal(renamed.fallbackReason, 'full-validation-path')
})

test('a fixture rename needs consumers of both names, and a deleted fixture still needs its consumer', async t => {
  const f = await fixture(t)
  const clock = 'test/refresh-clock.mjs', compiler = 'test/compile-topology-fixture.mjs'
  await f.put(clock, 'fixture\n')
  const base = f.commit()
  await f.move(clock, compiler)
  const renamed = f.commit()
  const clockOnly = nx(['auto-refresh', 'refresh-loop'], ['check-refresh', 'check-refresh-loop'])
  const compilerOnly = nx(['topology-client'], ['check-topology-client'])
  const both = nx(['auto-refresh', 'refresh-loop', 'topology-client'], ['check-refresh', 'check-refresh-loop', 'check-topology-client'])
  for (const pick of [clockOnly, compilerOnly, both]) {
    const plan = await planCi(f.options({ overrides: { OPENRIG_CI_PR_BASE: base }, affected: async () => pick }))
    assert.deepEqual(plan.paths, [compiler, clock])
    assert.equal(plan.fallbackReason, pick === both ? null : 'nx-incomplete-plan')
    assert.deepEqual(plan.executed.tests, pick === both ? both.tests : tests)
  }
  await f.remove(compiler)
  await f.put('README.md', 'updated docs\n')
  f.commit()
  const deleted = await planCi(f.options({ overrides: { OPENRIG_CI_PR_BASE: renamed } }))
  assert.deepEqual(deleted.paths, ['README.md', compiler])
  assert.equal(deleted.fallbackReason, 'nx-incomplete-plan')
  assert.deepEqual(deleted.executed.tests, tests)
})

test('diverged base uses PR merge-base, and exact merge checkout also includes merge-only changes', async t => {
  const f = await fixture(t)
  f.git('checkout', '-qb', 'pr')
  await f.put('docs/CI.md', 'first PR commit'); f.commit()
  await f.put('README.md', 'second PR commit'); const head = f.commit()
  f.git('checkout', '-q', 'base')
  await f.put('src/runtime.mjs', 'base-only change'); const base = f.commit()
  const options = { head, overrides: { OPENRIG_CI_PR_BASE: base } }
  f.git('checkout', '-q', 'pr')
  const diverged = await planCi(f.options(options))
  assert.equal(diverged.comparison.mergeBase, f.base)
  assert.deepEqual(diverged.paths, ['README.md', 'docs/CI.md'])
  f.git('checkout', '-q', 'base')
  f.git('merge', '-q', '--no-ff', '--no-commit', 'pr')
  await f.put('src/worker.ts', 'merge-only change'); const checkout = f.commit()
  const merged = await planCi(f.options({ ...options, checkout }))
  assert.deepEqual(merged.comparison.ranges, [{ from: f.base, to: head }, { from: base, to: checkout }])
  assert.deepEqual(merged.paths, ['README.md', 'docs/CI.md', 'src/worker.ts'])
  assert.equal(merged.fallbackReason, 'full-validation-path')
  assert.equal((await planCi(f.options({ ...options, checkout, overrides: { OPENRIG_CI_PR_BASE: f.base } }))).fallbackReason, 'unverified-merge-checkout')
})

test('untrusted checkout or unresolved dependencies fail closed with a reason', async t => {
  const f = await fixture(t)
  await f.put('docs/CI.md', 'changed'); f.commit()
  for (const [overrides, reason] of [
    [{ OPENRIG_CI_PR_BASE: '' }, 'missing-or-invalid-pr-sha'],
    [{ OPENRIG_CI_PR_BASE: '1'.repeat(40) }, 'missing-pr-commit'],
    [{ OPENRIG_CI_CHECKOUT: f.base }, 'checkout-revision-mismatch'],
    [{ OPENRIG_CI_PR_MODE: 'typo' }, 'invalid-pr-mode'],
  ]) {
    const result = await planCi(f.options({ overrides }))
    assert.equal(result.fallbackReason, reason)
    assert.deepEqual(result.executed.tests, tests)
  }
  const missingTest = await planCi({ ...f.options(), tests: tests.filter(file => file !== 'test/stage.test.mjs') })
  assert.equal(missingTest.fallbackReason, 'nx-incomplete-plan')
  const selectorError = await planCi({ ...f.options(), readPaths: async () => { throw new Error('private diagnostic') } })
  assert.equal(selectorError.fallbackReason, 'pr-path-error')
  assert.deepEqual(selectorError.executed.tests, tests)
  assert.ok(!JSON.stringify(selectorError).includes('private diagnostic'))
  const brokenDiff = await planCi({ ...f.options(), readPaths: options => readPrPaths({ ...options, git: async args => {
    if (args[0] === 'diff') throw new Error('diff exited nonzero')
    return f.git(...args)
  } }) })
  assert.equal(brokenDiff.fallbackReason, 'pr-path-error')
  assert.deepEqual(brokenDiff.comparison.ranges, [{ from: f.base, to: f.options().checkout }])
  await f.put('docs/new.md', 'not reviewed'); f.commit()
  assert.equal((await planCi(f.options())).fallbackReason, 'unclassified-path')
  await f.remove('docs/new.md'); await f.put(`${generated}unlisted.mjs`, 'not generated'); f.commit()
  assert.equal((await planCi(f.options())).fallbackReason, 'uninventoried-visualizer-asset')
  await f.put('not-committed', 'dirty')
  assert.equal((await planCi(f.options())).fallbackReason, 'dirty-checkout')
})

test('shallow histories and symlink additions under allowlisted paths never narrow', async t => {
  const f = await fixture(t)
  await symlink('README.md', path.join(f.cwd, 'SECURITY.md')); f.commit()
  assert.equal((await planCi(f.options())).fallbackReason, 'non-standard-file-mode')
  const clone = await mkdtemp(path.join(tmpdir(), 'openrig-shallow-impact-'))
  t.after(() => rm(clone, { recursive: true, force: true }))
  f.git('clone', '-q', '--depth=1', `file://${f.cwd}`, clone)
  assert.equal((await planCi({ ...f.options(), cwd: clone })).fallbackReason, 'shallow-history')
})

test('push, manual/full and non-default cells never consult the PR selector, even in apply mode', async t => {
  const f = await fixture(t)
  await f.put('docs/CI.md', 'changed'); f.commit()
  for (const options of [f.options({ overrides: { OPENRIG_CI_EVENT: 'push' } }),
    f.options({ overrides: { OPENRIG_CI_EVENT: 'api' } }), { ...f.options(), rigTarget: 'latest' },
    { ...f.options(), suite: 'core' }, { ...f.options(), version: '24.22.1' }]) {
    let plannerCalls = 0
    const result = await planCi({ ...options, readPaths: () => { plannerCalls++ }, affected: () => { plannerCalls++ } })
    assert.equal(plannerCalls, 0)
    assert.equal(result.mode, 'full')
    assert.equal(result.nx, undefined)
    assert.deepEqual(result.executed.tests, tests)
    assert.equal(result.executed.steps.includes('sandbox'), options.suite === 'orca')
  }
})

test('real audited Nx drives the default CircleCI plan for mixed paths and a generated rename', { skip: process.env.OPENRIG_TEST_NX !== 'true' }, async t => {
  const f = await fixture(t)
  await f.put('README.md', 'edited docs\n')
  await f.put('test/refresh-clock.mjs', 'edited fixture\n')
  await f.move(`${generated}old chunk.mjs`, `${generated}new chunk.mjs`)
  await f.put(`${generated}assets.json`, inventory('new chunk.mjs'))
  f.commit()
  const version = process.version.startsWith('v22.') ? node22 : node26
  const selection = await planCi({ ...f.options({ version }), affected: undefined })
  assert.equal(selection.mode, 'apply', JSON.stringify(selection))
  assert.equal(selection.method, 'nx')
  assert.equal(selection.nx.status, 'selected')
  assert.ok(selection.paths.includes(`${generated}old chunk.mjs`) && selection.paths.includes(`${generated}new chunk.mjs`))
  assert.deepEqual(selection.executed.tests, core('auto-refresh', 'intel-mac', 'language', 'refresh-loop', 'stage', 'topology', 'topology-client', 'topology-view'))
  assert.equal(selection.executed.steps.includes('sandbox'), version === node22)
  assert.ok(!selection.executed.tests.includes('test/runtime.test.mjs'))
})
