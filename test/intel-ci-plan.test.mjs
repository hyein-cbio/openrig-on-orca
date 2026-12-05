import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { planIntelCi } from '../ci/intel/plan.mjs'
import { runIntelCi } from '../ci/intel/run-ci.mjs'
import { readIntelPaths } from '../ci/pr-paths.mjs'
import { validateCell } from '../ci/run-ci.mjs'
import { ORCA_INTEL } from '../ci/intel/settings.mjs'
import { LIVE_CHECKS } from '../scripts/ci-support.mjs'
import { OPENRIG_VERSION } from '../src/runtime.mjs'

const baseline = 'test/fixtures/apple-silicon-baseline.json'
const tests = ['language', 'runtime', 'stage', 'topology-client', 'topology-view', 'topology'].map(name => `test/${name}.test.mjs`)
const docsNx = { status: 'selected', version: '24.1.1', targets: ['check-language', 'check-package', 'check-shipped-docs'],
  tests: ['test/language.test.mjs', 'test/stage.test.mjs'] }
const liveNx = { ...docsNx, targets: ['check-language', 'check-orca-live', 'check-package', 'check-topology-client', 'check-visualizer'],
  tests: tests.filter(file => file !== 'test/runtime.test.mjs') }
const docsSteps = ['source-secrets', 'dependencies', 'core-tests', 'orca-version', 'stage', 'inspect', 'tracked-clean']

async function fixture(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'openrig-intel-plan-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
  async function put(file, bytes) {
    const destination = path.join(cwd, file)
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, bytes)
  }
  const head = () => git('rev-parse', 'HEAD').trim()
  function commit() { git('add', '-A'); git('commit', '-qm', 'fixture'); return head() }
  git('init', '-q', '-b', 'main')
  for (const [key, value] of Object.entries({ 'user.name': 'CI Fixture', 'user.email': 'ci@example.invalid',
    'core.hooksPath': '/dev/null', 'commit.gpgsign': 'false' })) git('config', key, value)
  await put('.gitignore', '/ci-results/\n/test-reports/\n')
  await put('README.md', 'original docs\n')
  await put('managed-runtime/package-lock.json', '{}\n')
  await put(baseline, JSON.stringify({ files: { 'LICENSE': 'a'.repeat(64) } }))
  for (const file of tests) await put(file, '// Fixture\n')
  const base = commit()
  const options = (overrides = {}, affected = async () => docsNx) => ({ suite: 'orca', tests, checkout: head(), cwd, affected,
    metadata: { PATH: process.env.PATH, GITHUB_EVENT_NAME: 'workflow_dispatch', OPENRIG_INTEL_BASE_SHA: base,
      OPENRIG_INTEL_TARGET_SHA: head(), ...overrides } })
  return { cwd, git, put, commit, base, options }
}

function assertFull(selection, reason) {
  assert.equal(selection.mode, 'full')
  assert.equal(selection.fallbackReason, reason)
  assert.deepEqual(selection.planned.tests, tests)
  for (const step of ['tmux-preflight', 'typecheck', 'plugin-tests', 'stage', 'inspect', 'sandbox']) assert.ok(selection.planned.steps.includes(step))
  assert.ok(!selection.planned.steps.includes('plugin-worker-tests'))
}

const noNx = async () => assert.fail('Must not run Nx for an unverified comparison')

test('manual Intel uses the verified ancestor range and selects only docs checks with Nx', async t => {
  const f = await fixture(t)
  await f.put('README.md', 'edited docs\n')
  const target = f.commit()
  const plan = await planIntelCi(f.options({}, async ({ paths }) => {
    assert.deepEqual(paths, ['README.md'])
    return docsNx
  }))
  assert.equal(plan.mode, 'affected')
  assert.equal(plan.fallbackReason, null)
  assert.deepEqual(plan.comparison, { base: f.base, target, checkout: target, ranges: [{ from: f.base, to: target }] })
  assert.deepEqual(plan.nx, docsNx)
  assert.deepEqual(plan.planned, { tests: docsNx.tests, steps: docsSteps })
})

test('managed lockfile, runtime, SQLite-related scripts, worker, CI and unknown changes require full Intel validation', async t => {
  const f = await fixture(t)
  for (const file of ['managed-runtime/package-lock.json', 'src/runtime.mjs', 'src/worker.ts', 'scripts/intel/sandbox.mjs',
    'ci/nx/project.json', '.github/workflows/intel-mac-worker.yml', 'docs/unreviewed.md']) {
    f.git('reset', '--hard', f.base)
    await f.put('README.md', 'edited docs\n'); await f.put(file, 'changed\n'); f.commit()
    const plan = await planIntelCi(f.options({}, noNx))
    assertFull(plan, file === 'docs/unreviewed.md' ? 'unclassified-path' : 'full-validation-path')
    assert.deepEqual(plan.details, [file])
  }
})

test('manual Intel falls back for omitted, malformed, missing, divergent, shallow or failed comparisons', async t => {
  const f = await fixture(t)
  await f.put('README.md', 'edited docs\n')
  const target = f.commit()
  for (const [overrides, reason] of [
    [{ OPENRIG_INTEL_BASE_SHA: '' }, 'missing-base-sha'],
    [{ OPENRIG_INTEL_BASE_SHA: 'invalid' }, 'invalid-base-sha'],
    [{ OPENRIG_INTEL_BASE_SHA: '1'.repeat(40) }, 'missing-comparison-commit'],
    [{ OPENRIG_INTEL_HISTORY_FAILED: 'true' }, 'comparison-history-unavailable'],
    [{ OPENRIG_INTEL_BASE_SHA: target }, 'empty-diff'],
    [{ OPENRIG_INTEL_TARGET_SHA: f.base }, 'checkout-revision-mismatch'],
    [{ OPENRIG_INTEL_TARGET_SHA: '' }, 'checkout-revision-mismatch'],
    [{ GITHUB_EVENT_NAME: 'pull_request' }, 'not-manual-intel-orca'],
  ]) assertFull(await planIntelCi(f.options(overrides, noNx)), reason)

  f.git('checkout', '--detach', f.base)
  await f.put('README.md', 'unrelated branch\n')
  const unrelated = f.commit()
  f.git('checkout', 'main')
  assertFull(await planIntelCi(f.options({ OPENRIG_INTEL_BASE_SHA: unrelated }, noNx)), 'base-not-verified-ancestor')
  const shallow = path.join(f.cwd, 'shallow')
  f.git('clone', '-q', '--depth=1', `file://${f.cwd}`, shallow)
  assertFull(await planIntelCi({ ...f.options({}, noNx), cwd: shallow }), 'shallow-history')
  await rm(shallow, { recursive: true, force: true })
  const result = await planIntelCi({ ...f.options({}, noNx), readPaths: options => readIntelPaths({ ...options, git: async args => {
    if (args[0] === 'diff') throw new Error('private diff error')
    return f.git(...args)
  } }) })
  assertFull(result, 'intel-path-error')
  assert.doesNotMatch(JSON.stringify(result), /private diff error/)
})

test('manual Intel falls back when Nx install, audit, graph or completeness checks fail', async t => {
  const f = await fixture(t)
  await f.put('README.md', 'edited docs\n'); f.commit()
  for (const reason of ['nx-install-failed', 'nx-audit-failed', 'nx-graph-failed']) {
    assertFull(await planIntelCi(f.options({}, async () => ({ status: 'unavailable', reason }))), reason)
  }
  const result = await planIntelCi(f.options({}, async () => ({ ...docsNx, targets: ['check-language', 'check-package'] })))
  assertFull(result, 'nx-incomplete-plan')
  assert.equal(result.nx.version, docsNx.version)
  assertFull(await planIntelCi(f.options({}, async () => ({ ...docsNx, cleanupFailed: true }))), 'nx-cleanup-failed')
  assertFull(await planIntelCi(f.options({}, async () => { throw new Error('Nx command failed') })), 'nx-plan-error')
})

let nodeCell = process.version.slice(1)
if (nodeCell.startsWith('26.')) nodeCell = '26'
let runnable = process.getuid?.() !== 0
try { validateCell('orca', nodeCell, process.version) } catch { runnable = false }

test('Intel runner executes the selected steps, records them, and preserves full install/SQLite evidence gates', { skip: !runnable }, async t => {
  const f = await fixture(t)
  await f.put('README.md', 'edited docs\n'); f.commit()
  const output = path.join(f.cwd, 'ci-results', 'intl')
  const cli = path.join(f.cwd, 'fixture-orca')
  const calls = []
  const execute = async (file, args) => {
    calls.push([file, ...args])
    if (file === 'git' && args[0] === 'rev-parse') return { stdout: f.git(...args) }
    if (file === cli && args[0] === '--version') return { stdout: ORCA_INTEL.version }
    if (args[0] === 'ci/intel/ensure-tmux.mjs') return { stdout: JSON.stringify({ path: '/fixture/tmux' }) }
    if (args[1] === 'check') return { stdout: JSON.stringify({ ok: true, result: { panels: [] } }) }
    if (args[0] === 'scripts/intel/sandbox.mjs') {
      assert.equal(file, process.execPath)
      assert.deepEqual(args.slice(1, 4), ['--install', '--approve-plugin', '--output'])
      const live = args[4]
      await mkdir(live, { recursive: true })
      const report = { exitCode: 0, host: { platform: 'darwin', arch: 'x64' }, cleanup: { completed: true }, warnings: [],
        runtime: { nodeArch: 'x64', worker: { platform: 'darwin', arch: 'x64' }, sqlite: 'ready' },
        versions: { node: process.version, selectedNode: process.version, orca: ORCA_INTEL.version, openrig: OPENRIG_VERSION },
        visual: 'captured-seeded-profile', checks: [...LIVE_CHECKS, 'install-opened', 'first-install'].map(id => ({ id })) }
      await writeFile(path.join(live, 'report.json'), JSON.stringify(report))
    }
    return { stdout: '' }
  }
  async function run({ metadata, affected }, exitCode = 0) {
    calls.length = 0
    assert.equal(await runIntelCi(['--suite', 'orca', '--node-version', nodeCell, '--output', output, '--orca-cli', cli],
      { root: f.cwd, metadata, affected, execute, verifyHost: () => {} }), exitCode)
    return JSON.parse(await readFile(path.join(output, 'summary.json'), 'utf8'))
  }
  const docs = await run(f.options())
  assert.deepEqual(docs.steps.map(step => step.name), [...docsSteps, 'staging-cleanup'])
  assert.deepEqual(docs.executedTests, docsNx.tests)
  assert.deepEqual(calls.find(call => call[1] === '--test').filter(arg => arg.startsWith('test/')), docsNx.tests)
  assert.equal(docs.selection.nx.version, docsNx.version)
  assert.ok(!calls.some(call => call[1] === 'scripts/intel/sandbox.mjs' || call[2] === 'test'))
  await assert.rejects(access(calls.find(call => call[1] === 'scripts/stage.mjs')[2]), { code: 'ENOENT' })

  const full = await run(f.options({ OPENRIG_INTEL_BASE_SHA: '' }, noNx))
  assertFull(full.selection, 'missing-base-sha')
  assert.deepEqual(full.steps.map(step => step.name), [...full.selection.planned.steps, 'staging-cleanup'])
  assert.deepEqual(full.executedTests, tests)
  assert.deepEqual(calls.find(call => call[2] === 'test'), [cli, 'plugin', 'test', f.cwd, '--json'])
  assert.ok(full.live.checks.includes('first-install'))

  const wrongSource = await run(f.options({ OPENRIG_INTEL_TARGET_SHA: f.base }, noNx), 1)
  assert.equal(wrongSource.selection.fallbackReason, 'checkout-revision-mismatch')
  assert.deepEqual(wrongSource.executedTests, [])
  assert.deepEqual(calls, [['git', 'rev-parse', 'HEAD']])

  f.git('reset', '--hard', f.base)
  await f.put('src/plugin.css', 'edited styles\n'); f.commit()
  const live = await run(f.options({}, async () => liveNx))
  assert.equal(live.selection.mode, 'affected')
  assert.deepEqual(live.executedTests, liveNx.tests)
  assert.deepEqual(calls.find(call => call[2] === 'test'), [cli, 'plugin', 'test', path.join(f.cwd, 'src'), '--json'])
})

test('real audited Nx narrows a manual Intel docs comparison', { skip: process.env.OPENRIG_TEST_NX !== 'true' }, async t => {
  const f = await fixture(t)
  await f.put('README.md', 'edited docs\n'); f.commit()
  const plan = await planIntelCi({ ...f.options(), affected: undefined })
  assert.equal(plan.mode, 'affected', JSON.stringify(plan))
  assert.deepEqual(plan.nx.targets, docsNx.targets)
  assert.deepEqual(plan.planned, { tests: docsNx.tests, steps: docsSteps })
})
