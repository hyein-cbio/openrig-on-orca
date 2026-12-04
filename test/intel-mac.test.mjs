import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { LAUNCH_REVIEW_VERSIONS, OPENRIG_VERSION, configFrom, discover } from '../src/runtime.mjs'
import { buildPlan } from '../src/plans.mjs'
import { buildIntelHarness, runIntelSandbox } from '../scripts/intel/sandbox.mjs'
import { assertIntelReport } from '../scripts/intel/support.mjs'
import { LIVE_CHECKS } from '../scripts/ci-support.mjs'
import { ORCA } from '../ci/settings.mjs'
import { ORCA_INTEL, requireIntelMac } from '../ci/intel/settings.mjs'
import { installIntelOrca, verifyIntelArtifact } from '../ci/intel/bootstrap-orca.mjs'
import { ensureIntelTmux } from '../ci/intel/ensure-tmux.mjs'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

test('shared implementation, CI, manifest and tests match the reviewed shared-feature baseline', async () => {
  const baseline = JSON.parse(await readFile(path.join(root, 'test/fixtures/apple-silicon-baseline.json'), 'utf8'))
  assert.equal(Object.keys(baseline.files).length, 235)
  for (const [file, expected] of Object.entries(baseline.files)) {
    assert.equal(hash(await readFile(path.join(root, file))), expected, file + ' differs from the reviewed shared baseline')
  }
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
    versions: { node: 'v22.23.4', selectedNode: 'v22.23.4', orca: ORCA.version, openrig: '0.7.13' }, visual: 'captured-seeded-profile' }
  assertIntelReport(report, { install: true })
  for (const changed of [{ host: undefined }, { runtime: undefined }, { runtime: { ...report.runtime, nodeArch: 'arm64' } }, { runtime: { ...report.runtime, sqlite: 'failed' } }]) {
    assert.throws(() => assertIntelReport({ ...report, ...changed }))
  }
})

test('Intel live driver stages the same package as the shared harness and fails closed on drift', async () => {
  const original = await readFile(path.join(root, 'scripts/sandbox.mjs'), 'utf8')
  const driver = buildIntelHarness(original, root)
  assert.match(driver, /import \{ stagePlugin \} from "file:[^"\n]*\/scripts\/stage\.mjs"/)
  assert.match(driver, /file:.*src\/runtime.mjs/)
  assert.match(driver, /report.runtime =/)
  assert.equal(await readFile(path.join(root, 'scripts/sandbox.mjs'), 'utf8'), original)
  assert.throws(() => buildIntelHarness(original.replace('const exec = promisify(execFile)', ''), root), /contract changed/)
  const directory = await mkdtemp(path.join(tmpdir(), 'intel-driver-check-'))
  try {
    const file = path.join(directory, 'driver.mjs'); await writeFile(file, driver)
    execFileSync(process.execPath, ['--check', file])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Intel evidence preserves the normalized OpenRig version used by the frozen-launch guard', async () => {
  const original = await readFile(path.join(root, 'scripts/sandbox.mjs'), 'utf8')
  const driver = buildIntelHarness(original, root)
  const start = driver.indexOf('  report.versions.selectedNode =')
  const end = driver.indexOf('  const workspace = state.workspaces.find', start)
  const guard = driver.match(/^  const supportsFrozenLaunch = .*$/m)?.[0]
  assert.ok(start >= 0 && end > start && guard, 'Expected version checks in the generated harness')
  // Run the actual generated evidence and guard with inert stand-ins, not an Orca install.
  const verify = runInNewContext(`(async rigVersion => {
    const snapshot = { rigVersion, platform: 'darwin', arch: 'x64', sqlite: { status: 'ready' },
      tools: { rig: '/fixture/rig', node: '/fixture/node' }, ready: false, stage: 'installed-agent-deferred', tmuxVersion: 'tmux 3.8' }
    const state = { snapshot }, report = { versions: {} }, selectedNode = { version: 'v22.23.4', path: snapshot.tools.node }
    const config = {}, env = {}, install = true
    const rigInvocation = () => ({}), environment = () => ({}), invoke = async () => ({ stdout: 'x64' }), check = () => {}
    let rig, rigEnv
${driver.slice(start, end)}
${guard}
    return { openrig: report.versions.openrig, supportsFrozenLaunch }
  })`, { assert, LAUNCH_REVIEW_VERSIONS, OPENRIG_VERSION })
  const result = await verify(`${OPENRIG_VERSION} (b69cc929)`)
  assert.equal(result.openrig, OPENRIG_VERSION)
  assert.equal(result.supportsFrozenLaunch, true)
  await assert.rejects(verify('999.0.0 (different)'), /must use the supported OpenRig pin/)
})

test('shared Intel discovery preserves Node compatibility and reviewed Homebrew/MacPorts plans', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'intel-discover-plan-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const macports = path.join(temp, 'opt-local-bin'), brewBin = path.join(temp, 'usr-local-bin')
  await Promise.all([mkdir(macports), mkdir(brewBin)])
  const nodeBin = path.join(macports, 'node'), portBin = path.join(macports, 'port'), sudoBin = path.join(macports, 'sudo')
  await Promise.all([nodeBin, portBin, sudoBin].map(file => writeFile(file, '#!/bin/sh\n', { mode: 0o700 })))

  const config = configFrom({ root: path.join(temp, 'data'), nodePath: nodeBin, extraPath: macports })
  const discovered = await discover(config, {
    baseEnv: { HOME: temp, PATH: '/usr/bin:/bin' },
    platform: 'darwin',
    arch: 'x64',
    execute: async (_file, args, { env }) => {
      assert.ok(env.PATH.split(path.delimiter).includes('/opt/local/bin'))
      return { ok: true, stdout: args[0] === '-p' ? JSON.stringify({ version: 'v24.22.1', electron: false }) : '' }
    }
  })
  assert.equal(discovered.config.extraPath, macports)
  assert.equal(discovered.platform, 'darwin')
  assert.equal(discovered.arch, 'x64')
  assert.equal(discovered.tools.node, nodeBin)
  assert.equal(discovered.tools.port, portBin)
  assert.equal(discovered.nodes[0].compatible, true)

  const arm64 = await discover(configFrom({ root: path.join(temp, 'data'), nodePath: nodeBin }), {
    baseEnv: { HOME: temp, PATH: macports },
    platform: 'darwin',
    arch: 'arm64',
    execute: async (_file, args) => ({ ok: true, stdout: args[0] === '-p' ? JSON.stringify({ version: 'v26.14.0', electron: false }) : '' })
  })
  assert.equal(arm64.tools.node, nodeBin)
  assert.equal(arm64.nodes[0].compatible, true)

  const workspace = { id: 'local-intel', path: temp, hostId: 'local' }
  const portOnly = { ...discovered, tools: { ...discovered.tools, brew: null, port: portBin, sudo: sudoBin } }
  const portPlan = await buildPlan('install-tmux', discovered.config, portOnly, workspace, {}, { baseEnv: { HOME: temp, PATH: macports } })
  assert.match(portPlan.command, /port.*install.*tmux/)
  assert.ok(portPlan.command.includes(':/opt/local/bin:'))

  const brew = path.join(brewBin, 'brew')
  await writeFile(brew, '#!/bin/sh\n', { mode: 0o700 })
  const withBrew = { ...discovered, tools: { ...discovered.tools, brew, port: portBin, sudo: sudoBin } }
  const brewPlan = await buildPlan('install-tmux', discovered.config, withBrew, workspace, {}, { baseEnv: { HOME: temp, PATH: brewBin } })
  assert.match(brewPlan.command, /brew.*install.*tmux/)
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
    versions: { node: 'v22.23.4', selectedNode: 'v22.23.4', orca: ORCA.version, openrig: '0.7.13' },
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

  const duplicated = original + '\n// const exec = promisify(execFile)\n'
  assert.throws(() => buildIntelHarness(duplicated, root, argv), /contract changed/)

  if (process.platform === 'darwin' && process.arch === 'x64') {
    await assert.rejects(runIntelSandbox([]), /requires --output and complete cleanup/)
    await assert.rejects(runIntelSandbox(['--output', '/tmp/intel-out', '--keep']), /requires --output and complete cleanup/)
  } else {
    await assert.rejects(runIntelSandbox(['--output', '/tmp/intel-out']), /Intel-only/)
  }
})
