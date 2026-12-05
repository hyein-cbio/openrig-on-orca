import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { planCi } from '../ci/run-ci.mjs'
import { affectedPlan } from '../ci/nx/affected.mjs'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const tests = (await readdir(path.join(cwd, 'test'))).filter(file => file.endsWith('.test.mjs')).sort().map(file => `test/${file}`)
const project = 'openrig-on-orca-plan'
const node22 = '22.23.4'
const base = 'a'.repeat(40), head = 'b'.repeat(40)
const metadata = { OPENRIG_CI_EVENT: 'pull_request', OPENRIG_CI_PR_BASE: base, OPENRIG_CI_PR_HEAD: head, OPENRIG_CI_CHECKOUT: head }
const graph = (...targets) => ({ tasks: { tasks: Object.fromEntries(targets.map(target =>
  [`${project}:${target}`, { target: { project, target } }])) } })
const cleanAudit = { metadata: { vulnerabilities: { total: 0 } } }
const readJson = async file => JSON.parse(await readFile(file, 'utf8'))

function fakeCommands(t, { audit = cleanAudit, taskGraph = graph('check-language'), version = '24.1.1', fail } = {}) {
  const calls = []
  t.after(async () => {
    for (const workspace of new Set(calls.map(call => call.cwd))) await assert.rejects(access(workspace), { code: 'ENOENT' })
  })
  const execute = async (file, args, options) => {
    const kind = args[0] === 'install' || args[0] === 'audit' ? args[0] : 'graph'
    calls.push({ file, args, kind, ...options })
    if (kind === fail) throw new Error('DO_NOT_FORWARD_DIAGNOSTICS')
    if (kind === 'install') {
      await writeFile(path.join(options.cwd, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/nx': { version } } }))
      const catalog = await readJson(path.join(options.cwd, 'nx.json'))
      assert.ok(catalog.namedInputs.reviewedShared.includes('{workspaceRoot}/docs/CI.md'))
      const manifest = await readJson(path.join(options.cwd, 'package.json'))
      assert.equal(manifest.devDependencies.nx, 'latest')
      assert.equal(manifest.overrides.nx['minimatch@>=11.0.6 <=11.0.9'], '11.0.10')
      assert.equal(await readFile(args.find(arg => arg.startsWith('--userconfig=')).split('=')[1], 'utf8'), '')
      await assert.rejects(access(path.join(options.cwd, 'src')), { code: 'ENOENT' })
      return { stdout: '' }
    }
    return { stdout: JSON.stringify(kind === 'audit' ? audit : taskGraph) }
  }
  return { calls, execute }
}

test('Nx gets vetted paths verbatim in an audited disposable catalog with a clean environment', async t => {
  const { calls, execute } = fakeCommands(t, { taskGraph: graph('check-package', 'check-language') })
  const paths = ['README.md', 'src/visualizer/removed chunk.mjs']
  const result = await affectedPlan({ paths, tests, cwd, execute, env: { HOME: '/temporary/home', NPM_TOKEN: 'private', NODE_OPTIONS: '--private' } })
  assert.deepEqual({ ...result, seconds: 0 }, { status: 'selected', version: '24.1.1', targets: ['check-language', 'check-package'],
    tests: ['test/language.test.mjs', 'test/stage.test.mjs'], seconds: 0 })
  assert.deepEqual(calls.map(call => call.kind), ['install', 'audit', 'graph'])
  assert.ok(calls[0].args.includes('--ignore-scripts') && calls[0].args.includes('--prefer-online'))
  assert.ok(calls[1].args.includes('--audit-level=low') && calls[1].args.includes('--include=dev'))
  assert.ok(calls[2].args.includes('--stdin') && calls[2].args.includes('--graph=stdout'))
  assert.equal(calls[2].input, `${paths.join('\n')}\n`)
  assert.equal(calls[2].env.NX_DAEMON, 'false'); assert.equal(calls[2].env.NX_NO_CLOUD, 'true')
  for (const call of calls) {
    assert.notEqual(call.cwd, cwd)
    assert.equal(call.env.NPM_TOKEN, undefined); assert.equal(call.env.NODE_OPTIONS, undefined)
  }
})

test('Nx does not start if install or audit fails, and invalid graph evidence is not trusted', async t => {
  for (const [options, reason, expected] of [
    [{ fail: 'install' }, 'nx-install-failed', ['install']],
    [{ version: '25.0.0-rc.1' }, 'nx-install-failed', ['install']],
    [{ fail: 'audit' }, 'nx-audit-failed', ['install', 'audit']],
    [{ audit: { metadata: { vulnerabilities: { total: 1 } } } }, 'nx-audit-failed', ['install', 'audit']],
    [{ audit: {} }, 'nx-audit-failed', ['install', 'audit']],
    [{ taskGraph: graph('check-package') }, 'nx-graph-failed', ['install', 'audit', 'graph']],
    [{ taskGraph: graph('check-language', 'unexpected') }, 'nx-graph-failed', ['install', 'audit', 'graph']],
  ]) {
    const { calls, execute } = fakeCommands(t, options)
    const result = await affectedPlan({ paths: ['README.md'], tests, cwd, execute })
    assert.equal(result.status, 'unavailable'); assert.equal(result.reason, reason)
    assert.doesNotMatch(JSON.stringify(result), /DO_NOT_FORWARD_DIAGNOSTICS/)
    assert.deepEqual(calls.map(call => call.kind), expected)
  }
  const { calls, execute } = fakeCommands(t)
  for (const paths of [[], ['docs/new\nname.md'], ['docs/trailing ']]) {
    assert.equal((await affectedPlan({ paths, tests, cwd, execute })).reason, 'nx-unsupported-paths')
  }
  assert.deepEqual(calls, [])
  const withMissingTest = fakeCommands(t, { taskGraph: graph('check-language', 'check-package') })
  const result = await affectedPlan({ paths: ['README.md'], tests: tests.filter(file => file !== 'test/stage.test.mjs'),
    cwd, execute: withMissingTest.execute })
  assert.equal(result.reason, 'nx-graph-failed')
})

const prCell = { suite: 'orca', version: node22, rigTarget: 'supported', installTmux: true, tests, checkout: head, cwd, metadata }
const visualizerGraph = { status: 'selected', targets: ['check-language', 'check-orca-live', 'check-package', 'check-topology-client', 'check-visualizer'],
  tests: ['test/language.test.mjs', 'test/stage.test.mjs', 'test/topology-client.test.mjs', 'test/topology-view.test.mjs', 'test/topology.test.mjs'] }

test('Nx failures, cleanup errors, and incomplete graphs fail closed to the full live plan', async () => {
  const cases = [
    [{ status: 'unavailable', reason: 'nx-audit-failed' }, 'nx-audit-failed'],
    [{ ...visualizerGraph, cleanupFailed: true }, 'nx-cleanup-failed'],
    [{ ...visualizerGraph, targets: ['check-language'] }, 'nx-incomplete-plan'],
    [{ ...visualizerGraph, targets: visualizerGraph.targets.filter(target => target !== 'check-orca-live') }, 'nx-incomplete-plan'],
    [{ ...visualizerGraph, tests: ['test/language.test.mjs', 'test/no-such.test.mjs'] }, 'nx-incomplete-plan'],
  ]
  for (const [nx, reason] of [...cases, [null, 'nx-plan-error']]) {
    const selection = await planCi({ ...prCell, readPaths: async () => ({ paths: ['src/plugin.css'], scopes: { visualizer: true } }),
      affected: async () => { if (!nx) throw new Error('private detail'); return nx } })
    assert.equal(selection.mode, 'full'); assert.equal(selection.fallbackReason, reason)
    assert.deepEqual(selection.selected, selection.executed)
    assert.deepEqual(selection.executed.tests, tests)
    assert.ok(selection.executed.steps.includes('sandbox'))
    assert.doesNotMatch(JSON.stringify(selection), /private detail/)
  }
})

test('default apply requires every path-specific consumer even in a mixed graph', async t => {
  const cases = [
    ['src/plugin-client.mjs', ['check-refresh', 'check-plugin-state']],
    ['src/plugin-state.mjs', ['check-refresh', 'check-plugin-state']],
    ['src/refresh-loop.mjs', ['check-refresh', 'check-plugin-state', 'check-refresh-loop']],
    ['src/workspace-labels.mjs', ['check-workspace-labels']],
    ['test/refresh-clock.mjs', ['check-refresh', 'check-refresh-loop']],
    ['test/topology-client-fixture.mjs', ['check-topology-client']],
    ['test/compile-topology-fixture.mjs', ['check-topology-client']],
    ['test/fixtures/apple-silicon-baseline.json', ['check-baseline-fixture']],
  ]
  for (const [file, consumers] of cases) await t.test(file, async t => {
    const visualizer = file.startsWith('src/')
    const paths = ['docs/CI.md', file]
    const scopes = { shippedDocs: true, visualizer, sharedBaseline: true }
    const required = ['check-language', 'check-package', 'check-shipped-docs', 'check-intel-baseline',
      ...(visualizer ? ['check-orca-live', 'check-topology-client', 'check-visualizer'] : []), ...consumers]
    for (const omitted of [null, ...consumers]) {
      const taskGraph = graph(...required.filter(target => target !== omitted))
      const { execute } = fakeCommands(t, { taskGraph, version: '25.0.0' }) // Simulate a future release.
      const selection = await planCi({ ...prCell, readPaths: async () => ({ paths, scopes }),
        affected: options => affectedPlan({ ...options, execute }) })
      assert.equal(selection.nx.version, '25.0.0')
      assert.equal(selection.mode, omitted ? 'full' : 'apply', omitted)
      assert.equal(selection.fallbackReason, omitted ? 'nx-incomplete-plan' : null, omitted)
      assert.deepEqual(selection.executed.tests, omitted ? tests : selection.nx.tests)
      assert.ok(selection.executed.steps.includes('source-secrets'))
      if (omitted) assert.ok(selection.executed.steps.includes('sandbox'))
    }
  })
})

test('an unrecognized graph shape from a newer Nx release falls back to full validation', async t => {
  const { execute } = fakeCommands(t, { version: '25.0.0', taskGraph: { tasks: [] } })
  const selection = await planCi({ ...prCell, readPaths: async () => ({ paths: ['AGENTS.md'], scopes: {} }),
    affected: options => affectedPlan({ ...options, execute }) })
  assert.equal(selection.nx.version, '25.0.0')
  assert.equal(selection.fallbackReason, 'nx-graph-failed')
  assert.equal(selection.mode, 'full')
  assert.deepEqual(selection.executed.tests, tests)
})

test('configured full mode and guarded changes do not install or run Nx', async () => {
  let calls = 0
  const affected = () => { calls++ }
  const full = await planCi({ ...prCell, metadata: { ...metadata, OPENRIG_CI_PR_MODE: 'full' }, affected,
    readPaths: () => { calls++ } })
  assert.equal(full.fallbackReason, 'configured-full')
  assert.deepEqual(full.executed.tests, tests)
  const guarded = await planCi({ ...prCell, affected, readPaths: async () => ({ reason: 'full-validation-path' }) })
  assert.equal(guarded.fallbackReason, 'full-validation-path')
  assert.deepEqual(guarded.executed.tests, tests)
  assert.equal(calls, 0)
})

test('installed nx@latest distinguishes shipped docs, UI, and transitive fixtures', { skip: process.env.OPENRIG_TEST_NX !== 'true' }, async t => {
  const visualizer = ['check-intel-baseline', 'check-language', 'check-orca-live', 'check-package', 'check-topology-client', 'check-visualizer']
  const cases = [
    ['docs only', ['README.md'], ['check-language', 'check-package', 'check-shipped-docs']],
    ['visualizer only', ['src/plugin.css'], visualizer],
    ['refresh loop', ['src/refresh-loop.mjs'], [...visualizer, 'check-plugin-state', 'check-refresh', 'check-refresh-loop'].sort()],
    ['indirect compiler fixture', ['test/compile-topology-fixture.mjs'], ['check-language', 'check-topology-client']],
    ['mixed docs, removed asset, and fixture', ['docs/CI.md', 'src/visualizer/removed chunk.mjs', 'test/refresh-clock.mjs'],
      [...visualizer, 'check-refresh', 'check-refresh-loop', 'check-shipped-docs'].sort()],
  ]
  for (const [name, paths, targets] of cases) await t.test(name, async () => {
    const selection = await affectedPlan({ paths, tests, cwd })
    assert.equal(selection.status, 'selected', JSON.stringify(selection))
    assert.deepEqual(selection.targets, targets)
  })
})
