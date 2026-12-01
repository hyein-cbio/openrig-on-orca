import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { intelConfig, intelHost, isIntelMac } from '../src/intel/runtime.mjs'
import { configFrom, discover, environment, nodeSupported } from '../src/runtime.mjs'
import { buildPlan } from '../src/plans.mjs'
import { stagePlugin } from '../scripts/stage.mjs'
import { stageIntelPlugin } from '../scripts/stage-intel.mjs'
import { buildIntelHarness, runIntelSandbox } from '../scripts/intel/sandbox.mjs'
import { assertIntelReport } from '../scripts/intel/support.mjs'
import { LIVE_CHECKS } from '../scripts/ci-support.mjs'
import { ORCA } from '../ci/settings.mjs'
import { ORCA_INTEL, requireIntelMac } from '../ci/intel/settings.mjs'
import { installIntelOrca, verifyIntelArtifact } from '../ci/intel/bootstrap-orca.mjs'
import { ensureIntelTmux } from '../ci/intel/ensure-tmux.mjs'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

test('shared Apple Silicon implementation, CI, manifest and tests match the reviewed shared-feature baseline', async () => {
  const baseline = JSON.parse(await readFile(path.join(root, 'test/fixtures/apple-silicon-baseline.json'), 'utf8'))
  assert.equal(Object.keys(baseline.files).length, 236)
  for (const [file, expected] of Object.entries(baseline.files)) {
    assert.equal(hash(await readFile(path.join(root, file))), expected, file + ' must remain unchanged; Intel support belongs in additional files')
  }
})

test('Intel path policy preserves explicit paths, adds MacPorts once, and is inert on every other host', () => {
  const input = configFrom({ extraPath: '/chosen/bin' })
  const intel = intelConfig(input, 'darwin', 'x64')
  assert.equal(input.extraPath, '/chosen/bin')
  assert.equal(intel.extraPath, '/chosen/bin:/opt/local/bin')
  assert.deepEqual(intelConfig(intel, 'darwin', 'x64'), intel)
  assert.ok(environment(intel, { PATH: '/usr/bin' }).PATH.includes('/opt/local/bin'))
  for (const [platform, arch] of [['darwin', 'arm64'], ['linux', 'x64'], ['win32', 'x64']]) {
    assert.equal(intelConfig(input, platform, arch), input)
  }
  assert.throws(() => intelConfig({ extraPath: 'relative' }, 'darwin', 'x64'), /absolute/)
})

test('Intel worker adapter reads config without mutating storage, environment or non-config records', async () => {
  const stored = configFrom({ extraPath: '/user/bin' }), receipt = { terminalId: 'owned' }
  const calls = []
  const storage = { async get(key) { calls.push(['get', key]); return key === 'config.v1' ? stored : receipt },
    async set(key, value) { assert.equal(this, storage); calls.push(['set', key, value]) } }
  Object.freeze(storage)
  const orca = Object.freeze({ storage, panels: {}, host: {} }), originalPath = process.env.PATH
  const adapted = intelHost(orca, 'darwin', 'x64')
  assert.deepEqual(calls, [])
  assert.equal((await adapted.storage.get('config.v1')).extraPath, '/user/bin:/opt/local/bin')
  assert.equal(await adapted.storage.get('terminal:owned'), receipt)
  assert.equal(stored.extraPath, '/user/bin')
  assert.equal(process.env.PATH, originalPath)
  assert.equal(adapted.panels, orca.panels)
  await adapted.storage.set('receipt', receipt)
  assert.equal(calls.filter(c => c[0] === 'set').length, 1)
  assert.equal(intelHost(orca, 'darwin', 'arm64'), orca)
  assert.equal(intelHost(orca, 'linux', 'x64'), orca)
})

test('Intel staging selects an additional worker while keeping every original runtime file and grant intact', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'intel-stage-test-'))
  try {
    const original = path.join(directory, 'original'), intel = path.join(directory, 'intel')
    await stagePlugin(original); await stageIntelPlugin(intel)
    const a = JSON.parse(await readFile(path.join(original, 'orca-plugin.json'), 'utf8'))
    const b = JSON.parse(await readFile(path.join(intel, 'orca-plugin.json'), 'utf8'))
    assert.equal(a.main, 'src/worker.ts'); assert.equal(b.main, 'src/intel/worker.ts')
    assert.deepEqual({ ...b, main: a.main }, a)
    const baseline = JSON.parse(await readFile(path.join(root, 'test/fixtures/apple-silicon-baseline.json'), 'utf8'))
    for (const file of Object.keys(baseline.files).filter(f => f.startsWith('src/'))) {
      let bytes
      try { bytes = await readFile(path.join(original, file)) }
      catch (error) { if (error.code === 'ENOENT') continue; throw error } // Original staging excludes dev-only files.
      assert.equal(hash(await readFile(path.join(intel, file))), hash(bytes), file)
    }
    assert.match(await readFile(path.join(intel, 'src/intel/worker.ts'), 'utf8'), /activateOriginal/)
    await assert.rejects(stageIntelPlugin(intel), /must be empty/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Intel installer has an independent pin and refuses ARM64 instead of changing the original installer', async () => {
  assert.notEqual(ORCA_INTEL.sha256, ORCA.sha256)
  assert.match(ORCA.url, /macos-arm64/); assert.match(ORCA_INTEL.url, /macos-x64/)
  verifyIntelArtifact(ORCA_INTEL.sha256)
  assert.throws(() => verifyIntelArtifact(ORCA.sha256), /checksum mismatch/)
  requireIntelMac('darwin', 'x64')
  for (const [platform, arch] of [['darwin', 'arm64'], ['linux', 'x64'], ['darwin', 'ia32']]) {
    await assert.rejects(installIntelOrca('/unused', { platform, arch }), /Intel-only/)
  }
  const directory = await mkdtemp(path.join(tmpdir(), 'intel-corrupt-app-'))
  let executions = 0
  try {
    await assert.rejects(installIntelOrca(directory, { platform: 'darwin', arch: 'x64',
      fetcher: async url => { assert.equal(url, ORCA_INTEL.url); return new Response('invalid DMG') },
      execute: async () => { executions++ }
    }), /checksum mismatch/)
    assert.equal(executions, 0)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Intel tmux preflight is explicit verify-only and never enables automatic installation on ARM64', async () => {
  await assert.rejects(ensureIntelTmux({ platform: 'darwin', arch: 'arm64' }), /Intel-only/)
  await assert.rejects(ensureIntelTmux({ platform: 'darwin', arch: 'x64', install: true }), /verify-only/)
  let searchPath
  await assert.rejects(ensureIntelTmux({ platform: 'darwin', arch: 'x64', baseEnv: { PATH: '/chosen/bin' },
    find: async (_name, env) => { searchPath = env.PATH; return null }
  }), /mandatory/)
  assert.ok(searchPath.startsWith('/chosen/bin:'))
  assert.ok(searchPath.split(path.delimiter).includes('/opt/local/bin'))
})

test('Intel tmux preflight discovers user-local tools without relying on an interactive shell profile', async () => {
  let searchPath
  const result = await ensureIntelTmux({ platform: 'darwin', arch: 'x64', baseEnv: { HOME: '/Users/lab', PATH: '/usr/bin:/bin' },
    find: async (name, env) => {
      assert.equal(name, 'tmux'); searchPath = env.PATH
      return env.PATH.split(path.delimiter).includes('/Users/lab/.local/bin') ? '/Users/lab/.local/bin/tmux' : null
    },
    execute: async (_file, args) => ({ ok: true, stdout: args[0] === '-V' ? 'tmux 3.8\n' : args.includes('display-message') ? 'ci-probe\n' : '' })
  })
  assert.ok(searchPath.startsWith('/usr/bin:/bin:'))
  assert.equal(result.path, '/Users/lab/.local/bin/tmux')
  assert.equal(result.installAttempted, false)
  assert.equal(result.socketProbePassed, true)
  await assert.rejects(ensureIntelTmux({ platform: 'darwin', arch: 'x64', find: async () => null }), /docs\/INTEL-CI.md/)
})

test('Intel report strengthens only the additional validation path and rejects missing native evidence', () => {
  const report = { host: { platform: 'darwin', arch: 'x64' }, runtime: { nodeArch: 'x64', worker: { platform: 'darwin', arch: 'x64' }, sqlite: 'ready' },
    exitCode: 0, checks: [...LIVE_CHECKS, 'install-opened', 'first-install'].map(id => ({ id })),
    versions: { node: 'v22.23.4', orca: ORCA.version }, visual: 'captured-seeded-profile' }
  assertIntelReport(report, { install: true })
  for (const changed of [{ host: undefined }, { runtime: undefined }, { runtime: { ...report.runtime, nodeArch: 'arm64' } }, { runtime: { ...report.runtime, sqlite: 'failed' } }]) {
    assert.throws(() => assertIntelReport({ ...report, ...changed }))
  }
})

test('Intel live driver reuses the immutable original harness, selects Intel staging and fails closed on drift', async () => {
  const original = await readFile(path.join(root, 'scripts/sandbox.mjs'), 'utf8')
  const driver = buildIntelHarness(original, root)
  assert.match(driver, /stageIntelPlugin as stagePlugin/)
  assert.match(driver, /file:.*src\/runtime.mjs/)
  assert.match(driver, /report.runtime =/)
  assert.ok(driver.includes('split(/\\s/, 1)'))
  assert.equal(await readFile(path.join(root, 'scripts/sandbox.mjs'), 'utf8'), original)
  assert.throws(() => buildIntelHarness(original.replace("import { stagePlugin } from './stage.mjs'", ''), root), /contract changed/)
  const directory = await mkdtemp(path.join(tmpdir(), 'intel-driver-check-'))
  try {
    const file = path.join(directory, 'driver.mjs'); await writeFile(file, driver)
    execFileSync(process.execPath, ['--check', file])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Intel host detection, config defaults, tilde expansion and validation are strict on darwin/x64', () => {
  assert.equal(isIntelMac('darwin', 'x64'), true)
  for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'ia32'], ['linux', 'x64'], ['win32', 'x64']]) {
    assert.equal(isIntelMac(platform, arch), false)
  }
  const fromUndefined = intelConfig(undefined, 'darwin', 'x64')
  assert.equal(fromUndefined.extraPath, '/opt/local/bin')
  assert.equal(fromUndefined.provider, 'none')
  assert.equal(intelConfig(null, 'darwin', 'x64').extraPath, '/opt/local/bin')

  const alreadyFirst = intelConfig({ extraPath: '/opt/local/bin:/custom/bin', daemonPort: '43900' }, 'darwin', 'x64')
  assert.equal(alreadyFirst.extraPath, '/opt/local/bin:/custom/bin')
  assert.equal(alreadyFirst.daemonPort, '43900')

  const alreadyMiddle = intelConfig({ extraPath: '/first/bin:/opt/local/bin:/last/bin' }, 'darwin', 'x64')
  assert.equal(alreadyMiddle.extraPath, '/first/bin:/opt/local/bin:/last/bin')

  const tilde = intelConfig({ extraPath: '~/intel-tools:/usr/local/bin' }, 'darwin', 'x64')
  assert.ok(!tilde.extraPath.includes('~'))
  assert.ok(tilde.extraPath.endsWith(':/usr/local/bin:/opt/local/bin'))

  for (const bad of [{ provider: 'invalid' }, { daemonPort: '99999' }, { unknownKey: '1' }]) {
    assert.throws(() => intelConfig(bad, 'darwin', 'x64'), { code: 'invalid_config' })
    assert.equal(intelConfig(bad, 'darwin', 'arm64'), bad)
  }
})

test('Intel macOS runtime policy supports Node 22/24 and resolves explicit, MacPorts and Intel Homebrew paths in order', async t => {
  assert.equal(nodeSupported('v22.23.4', 'darwin', 'x64'), true)
  assert.equal(nodeSupported('v24.22.1', 'darwin', 'x64'), true)
  assert.equal(nodeSupported('v24.22.1', 'darwin', 'arm64'), false)
  for (const version of ['v20.19.0', 'v23.5.0', 'v26.0.0', 'invalid']) {
    assert.equal(nodeSupported(version, 'darwin', 'x64'), false)
  }

  const config = intelConfig({ extraPath: '/explicit/bin' }, 'darwin', 'x64')
  const segments = environment(config, { HOME: '/Users/intel', PATH: '/usr/bin:/bin' }).PATH.split(path.delimiter)
  assert.ok(segments.indexOf('/explicit/bin') < segments.indexOf('/opt/local/bin'))
  assert.ok(segments.indexOf('/opt/local/bin') < segments.indexOf('/usr/local/bin'))

  const temp = await mkdtemp(path.join(tmpdir(), 'intel-discover-plan-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const macports = path.join(temp, 'opt-local-bin'), brewBin = path.join(temp, 'usr-local-bin')
  await Promise.all([mkdir(macports), mkdir(brewBin)])
  const nodeBin = path.join(macports, 'node'), portBin = path.join(macports, 'port'), sudoBin = path.join(macports, 'sudo')
  await Promise.all([nodeBin, portBin, sudoBin].map(file => writeFile(file, '#!/bin/sh\n', { mode: 0o700 })))

  const discovered = await discover(intelConfig({ root: path.join(temp, 'data'), nodePath: nodeBin, extraPath: macports }, 'darwin', 'x64'), {
    baseEnv: { HOME: temp, PATH: macports },
    platform: 'darwin',
    arch: 'x64',
    execute: async (_file, args) => ({ ok: true, stdout: args[0] === '-p' ? JSON.stringify({ version: 'v24.22.1', electron: false }) : '' })
  })
  assert.equal(discovered.platform, 'darwin')
  assert.equal(discovered.arch, 'x64')
  assert.equal(discovered.tools.node, nodeBin)
  assert.equal(discovered.tools.port, portBin)
  assert.equal(discovered.nodes[0].compatible, true)

  const arm64Rejected = await discover(intelConfig({ root: path.join(temp, 'data'), nodePath: nodeBin }, 'darwin', 'arm64'), {
    baseEnv: { HOME: temp, PATH: macports },
    platform: 'darwin',
    arch: 'arm64',
    execute: async (_file, args) => ({ ok: true, stdout: args[0] === '-p' ? JSON.stringify({ version: 'v24.22.1', electron: false }) : '' })
  })
  assert.equal(arm64Rejected.tools.node, null)
  assert.equal(arm64Rejected.nodes[0].compatible, false)

  const workspace = { id: 'local-intel', path: temp, hostId: 'local' }
  const portOnly = { ...discovered, tools: { ...discovered.tools, brew: null, port: portBin, sudo: sudoBin } }
  const portPlan = await buildPlan('install-tmux', discovered.config, portOnly, workspace, {}, { baseEnv: { HOME: temp, PATH: macports } })
  assert.match(portPlan.command, /port.*install.*tmux/)

  const brew = path.join(brewBin, 'brew')
  await writeFile(brew, '#!/bin/sh\n', { mode: 0o700 })
  const withBrew = { ...discovered, tools: { ...discovered.tools, brew, port: portBin, sudo: sudoBin } }
  const brewPlan = await buildPlan('install-tmux', discovered.config, withBrew, workspace, {}, { baseEnv: { HOME: temp, PATH: brewBin } })
  assert.match(brewPlan.command, /brew.*install.*tmux/)
})

test('Intel host facade binds storage methods, handles fresh undefined config and forwards non-function properties', async () => {
  const calls = []
  const store = new Map()
  const storage = Object.freeze({
    namespace: 'openrig-test',
    async get(key) { assert.equal(this, storage); calls.push(['get', key]); return store.get(key) },
    async set(key, value) { assert.equal(this, storage); calls.push(['set', key, value]); store.set(key, value) },
    async delete(key) { assert.equal(this, storage); calls.push(['delete', key]); return store.delete(key) },
    async keys() { assert.equal(this, storage); calls.push(['keys']); return [...store.keys()] }
  })
  const orca = Object.freeze({ storage, panels: Object.freeze({ id: 'p' }), host: Object.freeze({ id: 'h' }) })
  const adapted = intelHost(orca, 'darwin', 'x64')

  assert.equal(adapted.storage.namespace, 'openrig-test')
  assert.equal((await adapted.storage.get('config.v1')).extraPath, '/opt/local/bin')
  assert.equal(await adapted.storage.get('missing-key'), undefined)
  await adapted.storage.set('config.v1', { extraPath: '/chosen/bin' })
  assert.equal(store.get('config.v1').extraPath, '/chosen/bin')
  assert.equal((await adapted.storage.get('config.v1')).extraPath, '/chosen/bin:/opt/local/bin')
  assert.deepEqual(await adapted.storage.keys(), ['config.v1'])
  assert.equal(await adapted.storage.delete('config.v1'), true)
  assert.deepEqual(await adapted.storage.keys(), [])
})

test('Intel staging ships only runtime Intel files, excludes tests and supports quoted CLI output', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'intel stage cli '))
  t.after(() => rm(base, { recursive: true, force: true }))
  const dest = path.join(base, 'out dir')
  await mkdir(dest)
  const stdout = execFileSync(process.execPath, [path.join(root, 'scripts/stage-intel.mjs'), dest], { encoding: 'utf8' })
  const info = JSON.parse(stdout)
  assert.equal(info.path, dest)
  assert.equal(info.target, 'darwin-x64')
  assert.ok(info.inspect.includes(`'${dest}'`))
  assert.ok(info.install.includes(`'${dest}'`))
  assert.deepEqual((await readdir(path.join(dest, 'src', 'intel'))).sort(), ['runtime.mjs', 'worker.ts'])

  const nonEmpty = path.join(base, 'non-empty')
  await mkdir(nonEmpty)
  await writeFile(path.join(nonEmpty, 'keep.txt'), 'preserve')
  await assert.rejects(stageIntelPlugin(nonEmpty), /must be empty/)
  assert.equal(await readFile(path.join(nonEmpty, 'keep.txt'), 'utf8'), 'preserve')
})

test('Intel tmux preflight handles missing PATH/HOME, MacPorts discovery, socket failures and CLI flag rejection', async () => {
  for (const [platform, arch] of [['darwin', 'arm64'], ['linux', 'x64'], ['win32', 'x64']]) {
    await assert.rejects(ensureIntelTmux({ platform, arch }), /Intel-only/)
  }

  let observedPath
  const macports = await ensureIntelTmux({
    platform: 'darwin',
    arch: 'x64',
    baseEnv: {},
    find: async (_name, env) => {
      observedPath = env.PATH
      return env.PATH.split(path.delimiter).includes('/opt/local/bin') ? '/opt/local/bin/tmux' : null
    },
    execute: async (_file, args) => ({ ok: true, stdout: args[0] === '-V' ? 'tmux 3.8\n' : args.includes('display-message') ? 'ci-probe\n' : '' })
  })
  assert.equal(macports.path, '/opt/local/bin/tmux')
  assert.equal(observedPath.includes('undefined'), false)

  await assert.rejects(ensureIntelTmux({
    platform: 'darwin',
    arch: 'x64',
    baseEnv: { PATH: '/opt/local/bin' },
    find: async () => '/opt/local/bin/tmux',
    execute: async (_file, args) => args[0] === '-V' ? { ok: true, stdout: 'tmux 3.8\n' } : { ok: false, stderr: 'socket denied' }
  }), error => {
    assert.doesNotMatch(error.message, /Provision tmux/)
    return true
  })

  assert.throws(() => execFileSync(process.execPath, [path.join(root, 'ci/intel/ensure-tmux.mjs'), '--install'], { stdio: 'pipe' }), error => {
    assert.match(String(error.stderr), /accepts no installation flags/)
    return true
  })
})

test('Intel report validation enforces native host, worker, SQLite, install checks and version contracts', () => {
  const base = {
    host: { platform: 'darwin', arch: 'x64' },
    runtime: { nodeArch: 'x64', worker: { platform: 'darwin', arch: 'x64' }, sqlite: 'ready' },
    exitCode: 0,
    checks: LIVE_CHECKS.map(id => ({ id })),
    versions: { node: 'v22.23.4', orca: ORCA.version },
    visual: 'captured-seeded-profile'
  }
  assertIntelReport(base, { install: false })
  assert.throws(() => assertIntelReport(base, { install: true }), /install-opened/)

  const withInstall = { ...base, checks: [...base.checks, { id: 'install-opened' }, { id: 'first-install' }] }
  assertIntelReport(withInstall, { install: true })

  for (const mutated of [
    { host: { platform: 'darwin', arch: 'arm64' } },
    { host: { platform: 'linux', arch: 'x64' } },
    { runtime: { ...base.runtime, worker: { platform: 'darwin', arch: 'arm64' } } },
    { runtime: { ...base.runtime, worker: { platform: 'linux', arch: 'x64' } } },
    { runtime: { ...base.runtime, worker: undefined } },
    { runtime: { ...base.runtime, sqlite: 'unavailable' } },
    { runtime: { ...base.runtime, sqlite: 'unverified' } },
    { checks: [...base.checks, { id: 'runtime-verified' }] },
    { versions: { node: 'v24.22.1', orca: ORCA.version } },
    { versions: { node: 'v22.23.4', orca: '1.4.259' } },
    { exitCode: 1 },
    { error: 'failed' },
    { visual: 'not-captured' }
  ]) {
    assert.throws(() => assertIntelReport({ ...base, ...mutated }, { install: false }))
  }
})

test('Intel live driver embeds argv, rewrites all relative imports, detects duplicate anchors and guards sandbox flags', async () => {
  const original = await readFile(path.join(root, 'scripts/sandbox.mjs'), 'utf8')
  const argv = ['--install', '--approve-plugin', '--output', '/tmp/intel output dir']
  const driver = buildIntelHarness(original, root, argv)
  assert.ok(driver.includes(`const args = new Set(${JSON.stringify(argv)})`))
  assert.ok(driver.includes(`optionValue(${JSON.stringify(argv)}, '--output')`))
  assert.ok(driver.includes("if (action === 'example-demo') { fixtureStarted = true; rigName = plan.example.rigName }"))
  assert.equal(/from ['"]\.{1,2}\//.test(driver), false, 'All relative imports must be resolved to absolute file URLs')
  for (const match of driver.matchAll(/from "(file:\/\/[^"]+)"/g)) {
    assert.ok(await readFile(fileURLToPath(match[1])), `Resolved import target should exist: ${match[1]}`)
  }

  const duplicated = original + "\n// import { stagePlugin } from './stage.mjs'\n"
  assert.throws(() => buildIntelHarness(duplicated, root, argv), /contract changed/)

  if (isIntelMac()) {
    await assert.rejects(runIntelSandbox([]), /requires --output and complete cleanup/)
    await assert.rejects(runIntelSandbox(['--output', '/tmp/intel-out', '--keep']), /requires --output and complete cleanup/)
  } else {
    await assert.rejects(runIntelSandbox(['--output', '/tmp/intel-out']), /Intel-only/)
  }
})
