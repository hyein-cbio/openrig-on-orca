#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { assertLiveReport, cleanCiEnvironment, optionValue } from '../scripts/ci-support.mjs'
import { findExecutable, OPENRIG_VERSION } from '../src/runtime.mjs'
import { installOrca } from './bootstrap-orca.mjs'
import { NODE26_BASELINE, NODES, ORCA, RIG_TARGETS } from './settings.mjs'
const exec = promisify(execFile)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

export function validateCell(suite, version, actualNode, rigTarget = 'supported') {
  if (!['core', 'orca'].includes(suite) || !NODES.includes(version)) throw new Error(`Unsupported CI cell: ${suite}/${version}`)
  if (!RIG_TARGETS.includes(rigTarget) || (suite !== 'orca' && rigTarget !== 'supported')) throw new Error(`Unsupported OpenRig target: ${suite}/${rigTarget}`)
  if (version !== '26') {
    if (actualNode !== `v${version}`) throw new Error('Node does not match the exact CI cell version')
    return
  }
  const actual = /^v26\.(\d+)\.\d+$/.exec(actualNode)
  if (!actual || Number(actual[1]) < Number(NODE26_BASELINE.split('.')[1])) {
    throw new Error(`The rolling CI cell needs stable Node 26 at or above ${NODE26_BASELINE}`)
  }
}
export async function resolveLatestRigVersion(fetcher = fetch) {
  const url = 'https://registry.npmjs.org/@openrig%2Fcli/latest'
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(12000) })
  if (!response.ok) throw new Error('Cannot resolve the official @openrig/cli latest npm tag')
  const release = await response.json()
  if (release?.name !== '@openrig/cli' || typeof release.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(release.version)) {
    throw new Error('The @openrig/cli latest tag did not return an exact stable version')
  }
  return release.version
}
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
export function junitForSteps(steps) {
  return `<testsuite name="macos-ci" tests="${steps.length}" failures="${steps.filter(s => !s.ok).length}">${steps.map(s => `<testcase classname="${xml(s.suite)}" name="${xml(s.name)}" time="${s.seconds}">${s.ok ? '' : '<failure message="Step failed; see allowlisted CI step log"/>'}</testcase>`).join('')}</testsuite>\n`
}
export function recordRunnerFailure(summary, error, name = 'runner-validation') {
  summary.error ||= error instanceof Error ? error.message : String(error)
  summary.exitCode = 1
  if (name !== 'runner-validation' || !summary.steps.some(step => !step.ok)) summary.steps.push({ suite: summary.suite, name, seconds: 0, ok: false })
}

export async function cleanupRunnerDownload(directory, summary, remove = rm) {
  if (!directory) return
  const started = Date.now()
  try {
    await remove(directory, { recursive: true, force: true })
    summary.steps.push({ suite: summary.suite, name: 'bootstrap-cleanup', seconds: (Date.now() - started) / 1000, ok: true })
    summary.bootstrapCleanup = 'complete'
  } catch (error) { recordRunnerFailure(summary, error, 'bootstrap-cleanup') }
}

function plannedSteps({ live, packaging, inspect, installTmux, rigTarget, scopedTests = false }) {
  return [
    'source-secrets',
    ...(live ? [...(installTmux ? ['tmux-install'] : []), 'tmux-preflight'] : []),
    'dependencies', 'core-tests',
    ...(live || inspect ? ['orca-version'] : []),
    ...(live ? ['orca-types', 'typecheck', scopedTests ? 'plugin-worker-tests' : 'plugin-tests', 'plugin-check'] : []),
    ...(live || packaging ? ['stage'] : []),
    ...(live || inspect ? ['inspect'] : []),
    ...(live ? [...(rigTarget === 'latest' ? ['openrig-latest-install'] : []), 'sandbox'] : []),
    'tracked-clean',
  ]
}

export async function planCi({ suite, version, rigTarget, installTmux, tests, checkout, cwd, env, metadata = process.env,
  select = async options => (await import('./pr-impact.mjs')).selectPrImpact(options),
}) {
  const all = { tests, steps: plannedSteps({ live: suite === 'orca', installTmux, rigTarget }) }
  if (metadata.OPENRIG_CI_EVENT !== 'pull_request' || suite !== 'orca' || rigTarget !== 'supported' ||
      ![NODES[0], '26'].includes(version)) return { mode: 'full', executed: all }

  const mode = metadata.OPENRIG_CI_PR_MODE || 'observe'
  const base = metadata.OPENRIG_CI_PR_BASE, head = metadata.OPENRIG_CI_PR_HEAD
  const expectedCheckout = metadata.OPENRIG_CI_CHECKOUT
  const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) ? value : null
  const comparison = { base: validSha(base), head: validSha(head), expectedCheckout: validSha(expectedCheckout), checkout: validSha(checkout) }
  let impact, selected
  try {
    impact = !['observe', 'apply'].includes(mode) ? { reason: 'invalid-pr-mode' }
      : await select({ base, head, expectedCheckout, checkout, tests, cwd, env })
    const node22 = version === NODES[0]
    selected = impact.reason ? all : {
      tests: impact.tests,
      steps: plannedSteps({ live: node22 && impact.ui, packaging: impact.packaging,
        inspect: node22 && impact.packaging, installTmux, rigTarget, scopedTests: true }),
    }
    if (!selected.tests.length || !selected.tests.every(file => tests.includes(file))) throw new Error('Invalid selected tests')
  } catch {
    impact = { reason: 'selector-error' }
    selected = all
  }
  return {
    mode: ['observe', 'apply'].includes(mode) ? mode : 'full', comparison: impact.comparison ?? comparison,
    paths: impact.paths ?? [], fallbackReason: impact.reason ?? null, ...(impact.details ? { details: impact.details } : {}),
    selected,
    omitted: { tests: tests.filter(file => !selected.tests.includes(file)), steps: all.steps.filter(step => !selected.steps.includes(step)) },
    executed: mode === 'apply' ? selected : all,
  }
}

export async function compareNxPlan({ selection, version, rigTarget, installTmux, tests, cwd, env,
  observe = async options => (await import('./nx/observe.mjs')).observeNx(options),
}) {
  if (!selection.comparison) return null // Not a default PR cell.
  if (selection.fallbackReason) return { status: 'full-guard', reason: selection.fallbackReason }
  try {
    const nx = await observe({ paths: selection.paths, tests, cwd, env })
    if (nx.status !== 'compared') return nx
    const { tests: nxTests, ...evidence } = nx
    const node22 = version === NODES[0]
    const packaging = nx.targets.includes('check-shipped-docs')
    const candidate = { tests: nxTests, steps: plannedSteps({
      live: node22 && nx.targets.includes('check-orca-live'), packaging, inspect: node22 && packaging,
      installTmux, rigTarget, scopedTests: true,
    }) }
    const difference = (from, to) => ({ tests: from.tests.filter(test => !to.tests.includes(test)),
      steps: from.steps.filter(step => !to.steps.includes(step)) })
    return { ...evidence, candidate, missingFromNx: difference(selection.selected, candidate),
      additionalInNx: difference(candidate, selection.selected) }
  } catch {
    return { status: 'unavailable', reason: 'nx-observer-error' }
  }
}

export function shouldProbeNxParity({ suite, version, rigTarget, metadata = process.env }) {
  return metadata.OPENRIG_CI_NX_OBSERVE === 'true' && metadata.OPENRIG_CI_EVENT === 'push' &&
    metadata.OPENRIG_CI_PUSH_REF === 'refs/heads/main' && suite === 'orca' && rigTarget === 'supported' &&
    [NODES[0], '26'].includes(version)
}

export async function runCi(argv) {
  const suite = optionValue(argv, '--suite'), version = optionValue(argv, '--node-version')
  const rigTarget = optionValue(argv, '--rig-version') ?? 'supported'
  const artifacts = path.resolve(optionValue(argv, '--output') || `ci-results/${suite || 'invalid'}`)
  const reports = path.join(root, 'test-reports')
  const env = cleanCiEnvironment(process.env)
  let downloadDirectory
  const downloads = async () => (downloadDirectory ??= await mkdtemp(path.join(tmpdir(), 'openrig-orca-ci-downloads-')))
  const summary = { suite, node: version, actualNode: process.version, platform: process.platform, arch: process.arch, steps: [], exitCode: 1 }
  await mkdir(artifacts, { recursive: true }); await mkdir(reports, { recursive: true })
  async function step(name, file, args, options = {}) {
    console.log(`CI: ${name}`)
    const started = Date.now()
    let result, ok = true
    try { result = await exec(file, args, { cwd: root, env, timeout: 600000, maxBuffer: 16 * 1024 * 1024, ...options }) }
    catch (error) { result = error; ok = false }
    await writeFile(path.join(artifacts, `${name}.log`), String(result.stdout || '') + String(result.stderr || ''))
    summary.steps.push({ suite, name, seconds: (Date.now() - started) / 1000, ok })
    if (!ok) throw new Error(`${name} failed; see ${name}.log`)
    return result.stdout
  }
  try {
    validateCell(suite, version, process.version, rigTarget)
    if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('CircleCI worker requires a managed macOS ARM64 VM')
    if (process.getuid?.() === 0) throw new Error('Run the CI worker as an unprivileged user')
    summary.source = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root, env })).stdout.trim()
    const tests = (await readdir(path.join(root, 'test'))).filter(p => p.endsWith('.test.mjs')).sort().map(p => `test/${p}`)
    const installTmux = argv.includes('--install-tmux') && process.env.CIRCLECI === 'true'
    summary.selection = await planCi({ suite, version, rigTarget, installTmux, tests, checkout: summary.source, cwd: root, env })
    const runs = name => summary.selection.executed.steps.includes(name)
    await step('source-secrets', process.execPath, ['scripts/scan-secrets.mjs'])
    if (process.env.OPENRIG_CI_NX_OBSERVE === 'true') {
      const nx = await compareNxPlan({ selection: summary.selection, version, rigTarget, installTmux, tests, cwd: root, env })
      if (nx) summary.selection.nx = nx
    }
    if (shouldProbeNxParity({ suite, version, rigTarget })) {
      console.log('CI: compare Nx and legacy plans on synthetic PR fixtures')
      try {
        const { probeNxParity } = await import('./nx/parity.mjs')
        summary.selection.nxParity = await probeNxParity({ suite, version, rigTarget, installTmux, tests, cwd: root, env,
          plan: planCi, compare: compareNxPlan })
      } catch {
        summary.selection.nxParity = { scope: 'synthetic-pr', status: 'unavailable', reason: 'nx-parity-observer-error' }
      }
    }
    if (runs('tmux-install')) {
      await step('tmux-install', process.execPath, ['ci/ensure-tmux.mjs', '--install'], { env: { ...env, CIRCLECI: 'true' } })
    }
    if (runs('tmux-preflight')) {
      summary.tmux = JSON.parse(await step('tmux-preflight', process.execPath, ['ci/ensure-tmux.mjs']))
      env.PATH = [env.PATH, path.dirname(summary.tmux.path)].filter(Boolean).join(path.delimiter)
    }
    const op = await findExecutable('op', env)
    await step('dependencies', op || 'npm', op ? ['plugin', 'run', '--', 'npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'] : ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])
    await step('core-tests', process.execPath, ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=./ci/junit-reporter.mjs', `--test-reporter-destination=${path.join(reports, `${suite}-core.xml`)}`, ...summary.selection.executed.tests])
    if (runs('orca-version')) {
      const provided = optionValue(argv, '--orca-cli')
      if (provided) env.ORCA_CLI_COMMAND = path.resolve(provided)
      else {
        const installed = await installOrca(path.join(await downloads(), 'orca'), { execute: (file, args, options = {}) => exec(file, args, { env, ...options }) })
        env.ORCA_CLI_COMMAND = installed.cli
        summary.bootstrap = { version: installed.version, sha256: installed.sha256, teamId: installed.teamId }
      }
      const actual = (await step('orca-version', env.ORCA_CLI_COMMAND, ['--version'])).trim()
      if (actual !== ORCA.version) throw new Error('Orca CLI version differs from compatibility pin')
    }
    const cli = env.ORCA_CLI_COMMAND
    if (runs('plugin-check')) {
      await step('orca-types', cli, ['plugin', 'types', root, '--json'])
      await step('typecheck', process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '-p', '.'])
      // Orca recursively finds *.test.mjs too. A root invocation would rerun all
      // core tests and defeat selection; src retains the Orca-loaded worker tests.
      const scopedTests = runs('plugin-worker-tests')
      await step(scopedTests ? 'plugin-worker-tests' : 'plugin-tests', cli, ['plugin', 'test', scopedTests ? path.join(root, 'src') : root, '--json'])
      const checked = JSON.parse(await step('plugin-check', cli, ['plugin', 'check', root, '--json']))
      if (!checked.ok || !checked.result.panels.every(p => !p.issues.length && !p.warnings.length)) throw new Error('Plugin panel check is incomplete or contains warnings')
    }
    if (runs('stage')) {
      const staged = JSON.parse(await step('stage', process.execPath, ['scripts/stage.mjs', path.join(await downloads(), 'stage')]))
      if (runs('inspect')) await step('inspect', cli, ['plugin', 'inspect', staged.path, '--json'])
    }
    if (runs('sandbox')) {
      const install = rigTarget === 'supported'
      const rigVersion = install ? OPENRIG_VERSION : await resolveLatestRigVersion()
      summary.rig = { target: rigTarget, expectedVersion: rigVersion }
      const liveEnv = { ...env, PATH: [path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter) }
      delete liveEnv.OPENRIG_TEST_RIG
      if (!install) {
        const prefix = path.join(await downloads(), 'openrig-latest')
        await step('openrig-latest-install', 'npm', ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/', `@openrig/cli@${rigVersion}`], { env: liveEnv })
        liveEnv.OPENRIG_TEST_RIG = path.join(prefix, 'node_modules', '.bin', 'rig')
      }
      const output = path.join(artifacts, 'live')
      await step('sandbox', process.execPath, ['scripts/sandbox.mjs', ...(install ? ['--install'] : []), '--approve-plugin', '--output', output], { env: liveEnv })
      const report = JSON.parse(await readFile(path.join(output, 'report.json'), 'utf8'))
      assertLiveReport(report, { install, nodeVersion: process.version, rigVersion })
      summary.live = { node: report.versions.selectedNode, openrig: report.versions.openrig, checks: report.checks.map(c => c.id), visual: report.visual }
    }
    await step('tracked-clean', 'git', ['diff', '--exit-code', 'HEAD'])
    summary.exitCode = 0
  } catch (error) { recordRunnerFailure(summary, error) }
  finally {
    await cleanupRunnerDownload(downloadDirectory, summary)
    await writeFile(path.join(artifacts, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
    await writeFile(path.join(reports, `${suite || 'invalid'}-steps.xml`), junitForSteps(summary.steps))
  }
  console.log(JSON.stringify(summary, null, 2))
  return summary.exitCode
}
if (process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()) process.exitCode = await runCi(process.argv.slice(2))
