import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { assertLiveReport, cleanCiEnvironment, isolatedProfileSeed, LIVE_CHECKS, optionValue, processSampleState, sandboxConfig, seedFreshOrcaProfile } from '../scripts/ci-support.mjs'
import { configFrom, discover, OPENRIG_VERSION } from '../src/runtime.mjs'
import { verifyArtifact, verifySignature } from '../ci/bootstrap-orca.mjs'
import { validateCell, junitForSteps, resolveLatestRigVersion } from '../ci/run-ci.mjs'
import { NODES, ORCA, RIG_TARGETS } from '../ci/settings.mjs'
import { parse } from 'yaml'

test('first-install sandbox ignores an available external rig before and after its private install', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'sandbox-rig-isolation-')))
  try {
    const external = path.join(root, 'external'), bin = path.join(external, 'bin')
    await mkdir(bin, { recursive: true })
    await symlink(process.execPath, path.join(bin, 'node'))
    await writeFile(path.join(bin, 'tmux'), '#!/bin/sh\n', { mode: 0o755 })
    await writeFile(path.join(bin, 'rig'), '#!/usr/bin/env node\n', { mode: 0o755 })
    await writeFile(path.join(external, 'package.json'), JSON.stringify({ name: '@openrig/cli' }))
    const config = sandboxConfig(root, { install: true, rigPath: path.join(bin, 'rig'), daemonPort: 43811, nodePath: path.join(bin, 'node') })
    const probes = []
    let sqliteOk = true
    const options = { baseEnv: { HOME: root, PATH: bin }, platform: 'darwin', arch: 'x64',
      execute: async (file, args) => {
        probes.push({ file, args })
        if (args[0] === '-p') return { ok: true, stdout: JSON.stringify({ version: 'v22.23.4', electron: false }) }
        if (args[0] === '-V') return { ok: true, stdout: 'tmux 3.8\n' }
        if (args.includes('--version')) return { ok: true, stdout: '0.7.13 (fixture)\n' }
        if (args[0] === '-e') return { ok: sqliteOk, stdout: '' }
        throw new Error('Unexpected discovery probe')
      } }
    // Control: the external fixture is discoverable and would satisfy the old empty-path setup.
    assert.equal((await discover(configFrom({ ...config, rigPath: '' }), options)).installed, true)
    probes.length = 0
    const before = await discover(config, options)
    assert.equal(before.tools.rig, null)
    assert.equal(before.installed, false)
    await assert.rejects(access(config.root), { code: 'ENOENT' })
    assert.equal(probes.some(p => p.args.includes('--version') || p.args[0] === '-e'), false)

    const pkg = path.join(config.root, 'runtime', 'node_modules', '@openrig', 'cli')
    await mkdir(path.join(pkg, 'bin'), { recursive: true })
    await mkdir(path.dirname(config.rigPath), { recursive: true })
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openrig/cli' }))
    const entry = path.join(pkg, 'bin', 'rig.mjs')
    await writeFile(entry, '#!/usr/bin/env node\n', { mode: 0o755 })
    await symlink(entry, config.rigPath)
    // Match the real harness's switch to its isolated HOME after installation.
    const installedConfig = configFrom({ ...config, homePath: path.join(root, 'home') })
    const installed = await discover(installedConfig, options)
    assert.equal(installed.tools.rig, config.rigPath)
    assert.equal(installed.installed, true)
    assert.equal(installed.ready, false)
    assert.equal(installed.stage, 'installed-agent-deferred')
    assert.ok(probes.some(p => p.args.includes(entry) && p.args.includes('--version')))
    assert.equal(probes.some(p => p.args.includes(path.join(bin, 'rig')) || p.args.some(a => a.includes(path.join(external, 'package.json')))), false)

    sqliteOk = false
    const broken = await discover(installedConfig, options)
    assert.equal(broken.installed, false)
    assert.equal(broken.tools.rig, config.rigPath)
    await rm(config.rigPath)
    assert.equal((await discover(installedConfig, options)).tools.rig, null)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('sandbox without install uses only the explicitly selected existing rig', () => {
  const config = sandboxConfig('/sandbox', { rigPath: './chosen-rig', daemonPort: 43811 })
  assert.equal(config.rigPath, path.resolve('./chosen-rig'))
  assert.equal(config.homePath, '/sandbox/home')
  assert.equal(config.provider, 'none')
  assert.equal(config.nodePath, process.execPath)
})

test('onboarding uses a fresh-profile migration seed with telemetry disabled, not a TCC/DB edit', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'orca-profile-seed-'))
  try {
    await seedFreshOrcaProfile(directory)
    const seed = JSON.parse(await readFile(path.join(directory, 'orca-data.json'), 'utf8'))
    assert.equal(seed.onboarding.closedAt, 1)
    assert.equal(seed.onboarding.outcome, 'dismissed')
    assert.equal(seed.settings.telemetry.optedIn, false)
    await assert.rejects(seedFreshOrcaProfile(directory), /new empty test profile/)
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, 'orca-data.json'), 'utf8')), isolatedProfileSeed())
  } finally { await rm(directory, { recursive: true, force: true }) }
})
test('CI forwards an allowlist, not credentials or local Orca account/runtime identities', () => {
  const env = cleanCiEnvironment({ PATH: '/bin', HOME: '/tmp/home', NPM_CONFIG_CACHE: '/tmp/cache', CIRCLE_TOKEN: 'secret', SSH_AUTH_SOCK: '/socket', CODEX_HOME: '/private', ORCA_RUNTIME_SOURCE_ID: 'wrong', OPENAI_API_KEY: 'secret', NODE_OPTIONS: 'unsafe', ORCA_CLI_COMMAND: '/test/orca', OPENRIG_CI_PR_MODE: 'apply', OPENRIG_CI_PR_BASE: 'a'.repeat(40) })
  assert.deepEqual(env, { PATH: '/bin', HOME: '/tmp/home', NPM_CONFIG_CACHE: '/tmp/cache', ORCA_CLI_COMMAND: '/test/orca', CI: 'true' })
})
test('live reports prove the selected runtime as well as lifecycle, capture and cleanup', () => {
  const report = { exitCode: 0, checks: [...LIVE_CHECKS, 'install-opened', 'first-install'].map(id => ({ id })), visual: 'captured-seeded-profile' }
  for (const nodeVersion of ['v22.23.4', 'v24.22.1', 'v26.13.0', 'v26.13.1', 'v26.14.0']) {
    const versions = { node: nodeVersion, selectedNode: nodeVersion, orca: ORCA.version, openrig: OPENRIG_VERSION }
    assertLiveReport({ ...report, versions }, { install: true, nodeVersion })
    assert.throws(() => assertLiveReport({ ...report, versions: { ...versions, selectedNode: undefined } }, { nodeVersion }), /harness and plugin/)
  }
  report.versions = { node: 'v26.14.0', selectedNode: 'v26.14.0', orca: ORCA.version, openrig: OPENRIG_VERSION }
  const options = { install: true, nodeVersion: 'v26.14.0' }
  const audited = { ...report, versions: { ...report.versions, openrig: '0.7.28' } }
  const auditedOptions = { nodeVersion: 'v26.14.0', rigVersion: '0.7.28' }
  assertLiveReport(audited, auditedOptions)
  const missingFrozenCheck = audited.checks.filter(check => check.id !== 'frozen-launch-review')
  assert.throws(() => assertLiveReport({ ...audited, checks: missingFrozenCheck }, auditedOptions), /frozen-launch-review/)
  const latest = { ...report, versions: { ...report.versions, openrig: '0.7.26' }, checks: report.checks.filter(check => !['first-install', 'install-opened', 'frozen-launch-review', 'frozen-terminal-launch'].includes(check.id)) }
  const latestOptions = { nodeVersion: 'v26.14.0', rigVersion: '0.7.26' }
  assert.throws(() => assertLiveReport(latest, latestOptions), /frozen-launch-version-guard/)
  latest.checks.push({ id: 'frozen-launch-version-guard' })
  assertLiveReport(latest, latestOptions)
  for (const [lane, laneOptions] of [[report, options], [latest, latestOptions]]) {
    const checks = lane.checks.filter(check => check.id !== 'live-agent-controls')
    assert.throws(() => assertLiveReport({ ...lane, checks }, laneOptions), /live-agent-controls/)
  }
  assert.throws(() => assertLiveReport({ ...latest, versions: report.versions }, latestOptions), /using OpenRig 0\.7\.26/)
  assert.throws(() => assertLiveReport(latest, { ...latestOptions, install: true }), /install-opened/)
  assert.throws(() => assertLiveReport({ ...report, versions: { ...report.versions, selectedNode: 'v22.23.4' } }, options), /harness and plugin/)
  assert.throws(() => assertLiveReport({ ...report, checks: report.checks.filter(c => c.id !== 'cleanup-complete') }, options), /cleanup-complete/)
  assert.throws(() => assertLiveReport({ ...report, error: 'failed' }, options), /did not succeed/)
  assert.throws(() => assertLiveReport({ ...report, visual: 'not-captured' }, options), /capture/)
})
test('CI cells require the exact pins or stable Node 26 at or above the rolling floor', () => {
  for (const suite of ['core', 'orca']) {
    for (const pin of NODES.filter(node => node !== '26')) validateCell(suite, pin, `v${pin}`)
    for (const version of ['v26.13.0', 'v26.14.0', 'v26.99.1']) validateCell(suite, '26', version)
  }
  for (const version of ['v22.23.4', 'v24.22.1', 'v26.12.9', 'v26.99.1-rc.1', 'v27.0.0']) {
    assert.throws(() => validateCell('orca', '26', version), /needs stable Node 26/)
  }
  assert.throws(() => validateCell('orca', '26.13.0', 'v26.13.1'), /exact CI cell version/)
  assert.throws(() => validateCell('orca', 'latest', 'v26.14.0'), /Unsupported/)
  assert.throws(() => validateCell('unknown', '26', 'v26.14.0'), /Unsupported/)
  for (const target of RIG_TARGETS) validateCell('orca', '26', 'v26.14.0', target)
  assert.throws(() => validateCell('core', '26', 'v26.14.0', 'latest'), /Unsupported OpenRig target/)
  assert.throws(() => validateCell('orca', '26', 'v26.14.0', 'next'), /Unsupported OpenRig target/)
})
test('latest OpenRig resolves the official npm tag to an exact stable version', async () => {
  const release = { name: '@openrig/cli', version: '0.7.26' }
  assert.equal(await resolveLatestRigVersion(async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/@openrig%2Fcli/latest')
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    return { ok: true, json: async () => release }
  }), release.version)
  for (const metadata of [{ ...release, name: 'different' }, { ...release, version: '0.7.26-rc.1' }, { ...release, version: '^0.7.26' }]) {
    await assert.rejects(resolveLatestRigVersion(async () => ({ ok: true, json: async () => metadata })), /exact stable version/)
  }
  await assert.rejects(resolveLatestRigVersion(async () => ({ ok: false })), /Cannot resolve/)
})
test('bootstrap verifies checksum and publisher before executing the pinned app', () => {
  verifyArtifact(ORCA.sha256)
  assert.throws(() => verifyArtifact('0'.repeat(64)), /checksum mismatch/)
  verifySignature(`Identifier=${ORCA.bundleId}\nTeamIdentifier=${ORCA.teamId}\n`)
  assert.throws(() => verifySignature('Identifier=other\nTeamIdentifier=other'), /publisher/)
})
test('JUnit escapes step names without dumping secret-bearing command output', () => {
  const xml = junitForSteps([{ suite: 'core', name: 'a<&"', seconds: 1, ok: false, stdout: 'NOT_INCLUDED_SECRET' }])
  assert.match(xml, /a&lt;&amp;&quot;/)
  assert.doesNotMatch(xml, /NOT_INCLUDED_SECRET/)
  assert.match(xml, /failures="1"/)
})
test('CircleCI uses managed macOS, pinned versions and no credential context or remote retries', async () => {
  const config = await readFile(new URL('../.circleci/config.yml', import.meta.url), 'utf8')
  for (const pin of ['26.4.1', 'm4pro.medium', 'circleci/node@7.2.1', '22.23.4', '24.22.1']) assert.ok(config.includes(pin))
  assert.doesNotMatch(config, /self-hosted|context:|pull_request_target|automatic_reruns/)
  assert.match(config, /store_test_results/); assert.match(config, /store_artifacts/)
  assert.doesNotMatch(config, /command -v tmux.*\|\| brew install/)
  const { workflows, jobs, parameters } = parse(config)
  const smoke = workflows['macos-validation']
  const full = workflows['macos-compatibility']
  assert.deepEqual(parameters['full-compatibility'], { type: 'boolean', default: false })
  assert.deepEqual(Object.keys(workflows), ['macos-validation', 'macos-compatibility'])
  assert.equal(full.when, 'pipeline.event.name == "api" and pipeline.parameters.full-compatibility')
  assert.match(smoke.when, /\(pipeline\.event\.name == "api" and not pipeline\.parameters\.full-compatibility\)/)
  assert.deepEqual(smoke.jobs.map(job => [Object.keys(job)[0], Object.values(job)[0].name]), [
    ['secrets', 'macos-secret-scan'], ['orca-live', 'macos-orca-live-node22'], ['orca-live', 'macos-orca-live-node26-latest'],
  ])
  assert.deepEqual(smoke.jobs.slice(1).map(job => job['orca-live']['node-version']), ['22.23.4', '26'])
  for (const job of smoke.jobs) {
    const [kind, cell] = Object.entries(job)[0]
    assert.deepEqual(full.jobs.find(candidate => candidate[kind]?.name === cell.name), job)
  }
  const core = full.jobs.flatMap(job => job.core ? [job.core] : [])
  assert.deepEqual(core.map(job => job['node-version']), ['22.23.4', '24.22.1'])
  for (const job of core) assert.deepEqual(job.requires, ['macos-secret-scan'])
  const live = full.jobs.flatMap(job => job['orca-live'] ? [job['orca-live']] : [])
  assert.equal(full.jobs.length, 1 + core.length + live.length)
  const supported = live.filter(job => !job.matrix)
  assert.deepEqual(supported.map(job => job['node-version']), [...NODES])
  assert.equal(new Set(supported.map(job => job.name)).size, NODES.length)
  const latest = live.filter(job => job.matrix)
  assert.equal(latest.length, 1)
  assert.deepEqual(latest[0].matrix.parameters, { 'node-version': [...NODES], 'rig-version': ['latest'] })
  for (const job of live) assert.deepEqual(job.requires, ['macos-secret-scan'])
  assert.deepEqual(jobs['orca-live'].parameters['rig-version'].enum, [...RIG_TARGETS])
  assert.equal(jobs['orca-live'].parameters['rig-version'].default, 'supported')
  assert.ok(supported.every(job => !job['rig-version'] || job['rig-version'] === 'supported'))
  const steps = jobs['orca-live'].steps
  assert.equal(steps[0].prepare['node-version'], '<< parameters.node-version >>')
  const validation = steps.find(step => step.run?.command.includes("--suite orca --node-version '<< parameters.node-version >>'")).run
  assert.match(validation.command, /^OPENRIG_CI_NX_OBSERVE="\$\{OPENRIG_CI_NX_OBSERVE:-true\}" node /)
  assert.match(validation.command, / --install-tmux$/)
  assert.deepEqual(validation.environment, {
    OPENRIG_CI_EVENT: '<< pipeline.event.name >>',
    OPENRIG_CI_PUSH_REF: '<< pipeline.event.github.ref >>',
    OPENRIG_CI_PR_BASE: '<< pipeline.event.github.pull_request.base.sha >>',
    OPENRIG_CI_PR_HEAD: '<< pipeline.event.github.pull_request.head.sha >>',
    OPENRIG_CI_CHECKOUT: '<< pipeline.git.revision >>',
  })
  assert.deepEqual(jobs.secrets.steps.slice(0, 2).map(step => step.prepare ?? step.run.command), [
    { 'node-version': '22.23.4' }, 'node ci/check-secrets.mjs --bootstrap',
  ])
  assert.deepEqual(jobs.secrets.steps[2].store_artifacts, { path: 'ci-results/secrets', destination: 'secret-scan' })
  assert.deepEqual(parse(config).commands.prepare.steps[0].checkout, { method: 'full' })
})
test('cleanup waits on macOS exit transitions but never treats an unrelated live PID as owned', () => {
  assert.equal(processSampleState('', ['/test']), 'gone')
  assert.equal(processSampleState('Z (Orca)', ['/test']), 'gone')
  assert.equal(processSampleState('?E (Orca)', ['/test']), 'exiting')
  assert.equal(processSampleState('S /app/Orca --user-data-dir=/test/profile', ['/test']), 'owned')
  assert.equal(processSampleState('S /app/Orca --user-data-dir=/personal', ['/test']), 'unproven')
})

test('CLI options reject missing and repeated values', () => {
  assert.equal(optionValue(['--output', '/tmp/report'], '--output'), '/tmp/report')
  assert.throws(() => optionValue(['--output', '--install'], '--output'))
  assert.throws(() => optionValue(['--output', '/tmp/a', '--output', '/tmp/b'], '--output'))
})
