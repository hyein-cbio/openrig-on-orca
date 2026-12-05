import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareNxPlan, planCi } from '../ci/run-ci.mjs'
import { observeNx } from '../ci/nx/observe.mjs'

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

function fakeCommands(t, { audit = cleanAudit, taskGraph = graph('check-language'), fail } = {}) {
  const calls = []
  t.after(async () => {
    for (const workspace of new Set(calls.map(call => call.cwd))) await assert.rejects(access(workspace), { code: 'ENOENT' })
  })
  const execute = async (file, args, options) => {
    const kind = args[0] === 'install' || args[0] === 'audit' ? args[0] : 'graph'
    calls.push({ file, args, kind, ...options })
    if (kind === fail) throw new Error('DO_NOT_FORWARD_DIAGNOSTICS')
    if (kind === 'install') {
      await writeFile(path.join(options.cwd, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/nx': { version: '24.1.1' } } }))
      const catalog = await readJson(path.join(options.cwd, 'nx.json'))
      assert.ok(catalog.namedInputs.reviewedShared.includes('{workspaceRoot}/docs/CI.md'))
      const manifest = await readJson(path.join(options.cwd, 'package.json'))
      assert.equal(manifest.devDependencies.nx, 'latest')
      assert.equal(manifest.overrides.nx['minimatch@>=11.0.6 <=11.0.9'], '11.0.10')
      assert.equal(await readFile(args.find(arg => arg.startsWith('--userconfig=')).split('=')[1], 'utf8'), '')
      await assert.rejects(access(path.join(options.cwd, 'src')), { code: 'ENOENT' })
    }
    return { stdout: JSON.stringify(kind === 'audit' ? audit : taskGraph) }
  }
  return { calls, execute }
}

test('Nx gets vetted paths verbatim in an audited disposable catalog with a clean environment', async t => {
  const { calls, execute } = fakeCommands(t, { taskGraph: graph('check-package', 'check-language') })
  const paths = ['README.md', 'src/visualizer/removed chunk.mjs']
  const result = await observeNx({ paths, tests, cwd, execute, env: { HOME: '/temporary/home', NPM_TOKEN: 'private', NODE_OPTIONS: '--private' } })
  assert.deepEqual({ ...result, seconds: 0 }, { status: 'compared', version: '24.1.1', targets: ['check-language', 'check-package'],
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
    [{ fail: 'audit' }, 'nx-audit-failed', ['install', 'audit']],
    [{ audit: { metadata: { vulnerabilities: { total: 1 } } } }, 'nx-audit-failed', ['install', 'audit']],
    [{ audit: {} }, 'nx-audit-failed', ['install', 'audit']],
    [{ taskGraph: graph('check-package') }, 'nx-graph-failed', ['install', 'audit', 'graph']],
    [{ taskGraph: graph('check-language', 'unexpected') }, 'nx-graph-failed', ['install', 'audit', 'graph']],
  ]) {
    const { calls, execute } = fakeCommands(t, options)
    const result = await observeNx({ paths: ['README.md'], tests, cwd, execute })
    assert.equal(result.status, 'unavailable'); assert.equal(result.reason, reason)
    assert.doesNotMatch(JSON.stringify(result), /DO_NOT_FORWARD_DIAGNOSTICS/)
    assert.deepEqual(calls.map(call => call.kind), expected)
  }
  const { calls, execute } = fakeCommands(t)
  for (const paths of [[], ['docs/new\nname.md'], ['docs/trailing ']]) {
    assert.equal((await observeNx({ paths, tests, cwd, execute })).reason, 'nx-unsupported-paths')
  }
  assert.deepEqual(calls, [])
})

test('comparison never replaces the existing execution plan and uses each lane’s step policy', async () => {
  for (const version of [node22, '26']) {
    const options = { suite: 'orca', version, rigTarget: 'supported', installTmux: true, tests, checkout: head, cwd, metadata,
      select: async () => ({ paths: ['src/plugin.css'], tests: ['test/auto-refresh.test.mjs', 'test/language.test.mjs'], ui: true, packaging: false }) }
    const selection = await planCi(options)
    const snapshot = structuredClone(selection)
    const compared = await compareNxPlan({ ...options, selection, observe: async ({ paths }) => {
      assert.deepEqual(paths, ['src/plugin.css'])
      return { status: 'compared', targets: ['check-language', 'check-orca-live'], tests: ['test/language.test.mjs', 'test/topology.test.mjs'] }
    } })
    assert.deepEqual(compared.missingFromNx, { tests: ['test/auto-refresh.test.mjs'], steps: [] })
    assert.deepEqual(compared.additionalInNx, { tests: ['test/topology.test.mjs'], steps: [] })
    assert.equal(compared.candidate.steps.includes('sandbox'), version === node22)
    assert.deepEqual(selection, snapshot)
    assert.deepEqual(selection.executed.tests, tests)
    const applied = await planCi({ ...options, metadata: { ...metadata, OPENRIG_CI_PR_MODE: 'apply' } })
    const appliedSnapshot = structuredClone(applied)
    assert.equal((await compareNxPlan({ ...options, selection: applied, observe: async () => { throw new Error('not for logs') } })).reason, 'nx-observer-error')
    assert.deepEqual(applied, appliedSnapshot)
  }
})

test('full and guarded changes never install Nx', async () => {
  const observe = () => assert.fail('Unexpected Nx invocation')
  assert.equal(await compareNxPlan({ selection: { mode: 'full' }, observe }), null)
  const full = { mode: 'observe', comparison: { base, head }, fallbackReason: 'full-validation-path' }
  assert.deepEqual(await compareNxPlan({ selection: full, observe }), { status: 'full-guard', reason: 'full-validation-path' })
})

test('installed nx@latest distinguishes shipped docs, UI, and transitive fixtures', { skip: process.env.OPENRIG_TEST_NX !== 'true' }, async () => {
  const docs = await observeNx({ paths: ['README.md'], tests, cwd })
  assert.equal(docs.status, 'compared', JSON.stringify(docs))
  assert.deepEqual(docs.targets, ['check-language', 'check-package', 'check-shipped-docs'])
  const mixed = await observeNx({ paths: ['docs/CI.md', 'src/visualizer/removed chunk.mjs', 'test/refresh-clock.mjs'], tests, cwd })
  assert.equal(mixed.status, 'compared', JSON.stringify(mixed))
  assert.deepEqual(mixed.targets, ['check-intel-baseline', 'check-language', 'check-orca-live', 'check-package', 'check-refresh',
    'check-shipped-docs', 'check-topology-client', 'check-visualizer'])
})
