#!/usr/bin/env node
// Disposable, real Orca + OpenRig integration smoke test. No model calls or copied logins.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readdir, readFile, realpath, copyFile, stat, lstat, symlink, unlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { configFrom, environment, findExecutable, OPENRIG_VERSION, quote, rigInvocation } from '../src/runtime.mjs'
import { stagePlugin } from './stage.mjs'
import { exampleBundle, writeExampleCommand } from '../src/examples.mjs'
import { prepareLaunchReview, stageLaunchProgram } from '../src/launch-review.mjs'
import { assertPiReconnectReport, cleanCiEnvironment, formatSandboxError, invokeOrcaJson, optionValue, processSampleState, sandboxConfig, seedFreshOrcaProfile } from './ci-support.mjs'
import { startTopologyPreview } from './preview-topology.mjs'
import { checkTopologyDrilldown } from './topology-browser-checks.mjs'
import { messageRequest } from '../src/seat-tasks.mjs'
import { launchTestDesktop, checkPiLiveReconnect, instrumentReconnectWorker } from './pi-live-reconnect.mjs'

const exec = promisify(execFile)
const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const root = await mkdtemp(path.join(tmpdir(), 'openrig-for-orca-'))
const stage = path.join(root, 'plugin')
const project = path.join(root, 'project')
const home = path.join(root, 'home')
const cli = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' && !process.env.ORCA_WORKSPACE_ID ? 'orca-ide' : 'orca')
const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const piLiveReconnect = args.has('--pi-live-reconnect')
const output = optionValue(process.argv.slice(2), '--output')
const artifactDirectory = output ? path.resolve(output) : root
const env = { ...(piLiveReconnect ? cleanCiEnvironment(process.env) : process.env), ORCA_USER_DATA_PATH: path.join(root, 'orca'), ORCA_BACKGROUND_LAUNCH: '1' }
for (const key of Object.keys(env)) {
  if (key.startsWith('ORCA_RUNTIME_SOURCE_') || ['ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE', 'ORCA_WORKSPACE_ID', 'ORCA_WORKTREE_ID', 'ORCA_TERMINAL_HANDLE', 'ORCA_PANE_KEY', 'ORCA_AGENT_PANE', 'ORCA_TAB_ID'].includes(key)) delete env[key]
}
const report = { root, checks: [], warnings: [], versions: { node: process.version, orca: null, openrig: OPENRIG_VERSION }, exitCode: 1, visual: 'not-captured' }
const check = (id, detail) => report.checks.push({ id, detail })
let fixtureStarted = false, daemonStarted = false, daemonStartPending = false, loaded = false, runtimePid, terminalId, rig, rigEnv
let ownedWorkspacePaths = [project]
let rigName
let frozenFixture, previewServer, previewPage, observedPodFixture, testDesktop, browserStep = ''

async function invoke(command, argv, options = {}) {
  return exec(command, argv, { cwd: source, env, timeout: 45000, maxBuffer: 4 * 1024 * 1024, ...options })
}
async function orca(argv, allowFailure = false, options) {
  return invokeOrcaJson(invoke, cli, argv, allowFailure, options)
}
async function request(name, data, options) {
  return (await orca(['plugin', 'dev', 'request', stage, name, ...(data === undefined ? [] : ['--data', JSON.stringify(data)])], false, options)).result.result
}
async function availablePort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}
async function until(check, timeout = 20000) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try { return await check() } catch (error) { last = error; await new Promise(resolve => setTimeout(resolve, 200)) }
  }
  throw last || new Error('Timed out')
}
const daemonReservationReleased = () => assert.rejects(stat(path.join(rigEnv.OPENRIG_HOME, 'daemon-start.lock')), { code: 'ENOENT' })
async function recoverUnpublishedDaemon(expectedLock) {
  const instance = await realpath(rigEnv.OPENRIG_HOME), sandbox = await realpath(root)
  assert.equal(instance, path.join(sandbox, 'data', 'instance'), 'Unpublished recovery is limited to this sandbox instance')
  const lock = path.join(instance, 'daemon-start.lock'), record = path.join(instance, 'daemon.json')
  const before = await lstat(lock)
  if (expectedLock) assert.ok(before.dev === expectedLock.dev && before.ino === expectedLock.ino && before.ctimeMs === expectedLock.ctimeMs, 'The startup reservation was replaced')
  assert.ok(before.isFile() && before.size <= 16_384, 'Unverified native startup reservation')
  const text = await readFile(lock, 'utf8'), [launcher, child, extra] = text.trim().split('\n').map(line => JSON.parse(line))
  const validPid = pid => Number.isSafeInteger(pid) && pid > 1 && pid <= 2147483647
  assert.ok(!extra && validPid(launcher?.launcherPid) && (!child || validPid(child.childPid)), 'Unverified native startup PIDs')
  const gone = pid => {
    try { process.kill(pid, 0); return false } catch (error) { if (error.code === 'ESRCH') return true; throw error }
  }
  const unchanged = async () => {
    const current = await lstat(lock)
    assert.ok(current.isFile() && current.dev === before.dev && current.ino === before.ino && current.size === before.size, 'The startup reservation changed')
    assert.equal(await readFile(lock, 'utf8'), text, 'The startup reservation content changed')
    await assert.rejects(lstat(record), { code: 'ENOENT' })
  }
  assert.ok(gone(launcher.launcherPid), 'The native launcher may still publish a daemon')
  assert.ok(child, 'The reservation has no recorded child PID; absence cannot be proven')
  const evidence = await until(async () => {
    const published = await lstat(record).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (published) return 'published' // Let the native stop path handle the published instance.
    // No portable handle ties a kill to this unpublished process rather than a
    // reused PID. Wait for Native publication or exit; otherwise retain the lock.
    await unchanged()
    assert.ok(gone(child.childPid), 'The reserved child may still be live; the reservation was kept for Native recovery')
    return 'gone'
  }, 8000)
  if (evidence === 'published') return
  await unchanged()
  await unlink(lock) // Only a matching private reservation whose launcher and child have both exited.
}
async function executePlan(action, workspaceId) {
  const plan = await request('setup.prepare', { action, workspaceId })
  assert.equal(plan.workspaceId, workspaceId)
  if (action === 'start-daemon') daemonStarted = daemonStartPending = true
  const result = await request('setup.execute', { planId: plan.id, workspaceId })
  check(action === 'install-rig' ? 'install-opened' : action === 'start-daemon' ? 'daemon-opened' : action === 'example-demo' ? 'example-opened' : `${action}-opened`, `Confirmed ${action} opens an Orca terminal`)
  return { ...result, plan }
}

console.log(`Sandbox directory: ${root}`)
sandbox: try {
  if (piLiveReconnect) {
    assert.ok(!keep && !args.has('--install'), 'Live Pi reconnect uses an existing OPENRIG_TEST_RIG and always cleans up')
    assert.ok(path.isAbsolute(cli), 'Set ORCA_CLI_COMMAND to the absolute Orca CLI path')
    assert.ok(path.isAbsolute(process.env.ORCA_TEST_APP_EXECUTABLE || ''), 'Set ORCA_TEST_APP_EXECUTABLE to the absolute Orca desktop executable path')
    assert.ok(path.isAbsolute(process.env.OPENRIG_TEST_RIG || ''), 'Set OPENRIG_TEST_RIG to the absolute npm-installed OpenRig executable path')
    report.versions.orcaCli = (await invoke(cli, ['--version'])).stdout.trim()
    assert.match(report.versions.orcaCli, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/, 'Could not determine the Orca CLI version')
  }
  await Promise.all([stagePlugin(stage), mkdir(project), mkdir(home), seedFreshOrcaProfile(path.join(root, 'orca'))])
  if (piLiveReconnect) await instrumentReconnectWorker(stage)
  const install = args.has('--install')
  const rigPath = process.env.OPENRIG_TEST_RIG
  if (!rigPath && !install) throw new Error('Set OPENRIG_TEST_RIG to an existing rig executable, or use --install to test the first-run installer in an Orca terminal')
  // Installation reuses the real npm/1Password environment; no provider/daemon runs until HOME
  // is switched to the isolated home below. Only npm cache and the private prefix are written.
  let config = sandboxConfig(root, { install, rigPath, daemonPort: await availablePort() })
  if (piLiveReconnect) {
    const bin = path.join(root, 'bin'), tmux = await findExecutable('tmux', env)
    assert.ok(tmux, 'An installed tmux executable is required')
    await mkdir(bin)
    // Orca's trusted worker inherits PATH but strips profile and other private env variables.
    // Route CLI/terminal lookups back to this profile even from the worker's restricted env.
    const writeShim = (name, variable, value, executable) => writeFile(path.join(bin, name),
      `#!/bin/sh\nexport ${variable}=${quote(value)}\nexec ${quote(executable)} "$@"\n`, { mode: 0o700, flag: 'wx' })
    await Promise.all([
      writeShim(process.platform === 'linux' ? 'orca-ide' : 'orca', 'ORCA_USER_DATA_PATH', env.ORCA_USER_DATA_PATH, cli),
      writeShim('tmux', 'TMUX_TMPDIR', home, tmux)
    ])
    Object.assign(env, { HOME: home, PATH: `${bin}${path.delimiter}${env.PATH}`, XDG_CONFIG_HOME: path.join(home, '.config'), ORCA_CLI_COMMAND: cli, TMUX_TMPDIR: home })
    config = configFrom({ ...config, tmuxPath: path.join(bin, 'tmux') })
    const selected = await rigInvocation(config.rigPath, config.nodePath)
    report.versions.openrig = (await invoke(selected.file, [...selected.args, '--version'], { env: environment(config, env) })).stdout.trim().split(/\s/, 1)[0]
    assert.match(report.versions.openrig, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/, 'Could not determine the OpenRig CLI version')
    for (const key of ['XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE']) if (process.env[key]) env[key] = process.env[key]
    const { ORCA_BACKGROUND_LAUNCH: _background, ...desktopEnv } = env
    testDesktop = launchTestDesktop(process.env.ORCA_TEST_APP_EXECUTABLE, desktopEnv)
  }
  // Use the explicitly launched desktop for this mode; don't ask the CLI to launch a second app.
  const opened = testDesktop ? await until(async () => {
    testDesktop.assertRunning()
    const status = await orca(['status'])
    assert.equal(status.result.app.pid, testDesktop.pid, 'The CLI must target the launched Live Pi desktop')
    assert.equal(status.result.runtime.state, 'ready')
    return status
  }, 30000) : await orca(['open'])
  report.versions.orca = opened.result.runtime.appVersion
  const candidatePid = opened.result.app.pid
  const appCommand = (await invoke('ps', ['-p', String(candidatePid), '-o', 'command='])).stdout
  assert.ok(appCommand.includes(path.join(root, 'orca')) || appCommand.includes(await realpath(path.join(root, 'orca'))), 'Refusing to use an Orca process outside the isolated profile')
  runtimePid = candidatePid
  if (testDesktop) {
    assert.equal(runtimePid, testDesktop.pid, 'The CLI must target the launched Live Pi desktop')
    assert.equal(report.versions.orca, report.versions.orcaCli, 'Use the CLI from the same Orca release as the desktop')
  } else assert.equal(report.versions.orca, '1.4.258', 'The seeded onboarding contract is pinned to Orca 1.4.258')
  await until(async () => {
    const result = await orca(['status'])
    assert.equal(result.result.runtime.state, 'ready')
  })
  await orca(['repo', 'add', '--path', project, '--kind', 'folder'])
  let load = await orca(['plugin', 'dev', 'load', stage], true)
  if (!load.ok && load.error?.code === 'approval_required') {
    const data = load.error.data
    console.log(`Plugin grants: ${data.grants.execution}; ${data.grants.capabilities.map(c => c.kind).join(', ')}`)
    if (!args.has('--approve-plugin')) throw new Error('Review the grants above, then rerun with --approve-plugin to approve only this staged plugin in the isolated Orca')
    assert.equal(data.grants.execution, 'trusted-worker')
    assert.deepEqual(data.grants.capabilities.map(c => c.kind).sort(), ['storage:own', 'terminal:send', 'workspace:read'])
    load = await orca(['plugin', 'dev', 'load', stage, '--approve', data.approvalFingerprint])
  }
  if (!load.ok) throw new Error(load.error.message)
  loaded = true
  let state = await request('config.save', config)
  ownedWorkspacePaths = [...new Set(state.workspaces.map(w => w.path))]
  const target = state.workspaces.find(w => path.resolve(w.path) === path.resolve(project))
  assert.ok(target, 'The sandbox fixture workspace must be selected explicitly')
  if (install) {
    assert.equal(state.snapshot.installed, false)
    await executePlan('install-rig', target.id)
    await until(async () => {
      state = await request('environment.scan')
      assert.equal(state.snapshot.installed, true)
    }, 180000)
    check('first-install', `First-run installer downloaded OpenRig ${OPENRIG_VERSION} in an actual Orca terminal`)
    config = configFrom({ ...config, homePath: home })
    state = await request('config.save', config)
  }
  assert.equal(state.snapshot.installed, true, JSON.stringify(state.snapshot.sqlite))
  const selectedNode = state.snapshot.nodes.find(node => node.path === state.snapshot.tools.node && node.compatible)
  assert.equal(selectedNode?.version, process.version, 'The plugin must use the exact Node version of this test')
  assert.equal(await realpath(selectedNode.path), await realpath(process.execPath), 'The plugin must use the test Node binary')
  report.versions.selectedNode = selectedNode.version
  report.versions.openrig = state.snapshot.rigVersion.trim().split(/\s+/, 1)[0]
  if (install) assert.equal(report.versions.openrig, OPENRIG_VERSION, 'The plugin installer must use the supported OpenRig pin')
  rig = await rigInvocation(state.snapshot.tools.rig, selectedNode.path)
  rigEnv = environment(config, env)
  assert.equal(state.snapshot.ready, false)
  assert.equal(state.snapshot.stage, 'installed-agent-deferred')
  check('runtime-verified', `Plugin selected Node ${selectedNode.version}; tmux and a real SQLite query passed without agent/auth`)
  const workspace = state.workspaces.find(w => path.resolve(w.path) === path.resolve(project))
  assert.ok(workspace, 'The sandbox fixture workspace must be selected explicitly')
  await executePlan('start-daemon', workspace.id)
  await until(async () => { const data = await request('seats.list'); assert.deepEqual(data.seats, []); await daemonReservationReleased() })
  daemonStartPending = false
  check('daemon-no-agents', 'Isolated loopback daemon starts with no kernel or agents')
  if (piLiveReconnect) {
    browserStep = 'native-empty-inventory'
    const inventory = await request('pods.list', { source: 'configured' })
    assert.equal(inventory.connection.home, await realpath(rigEnv.OPENRIG_HOME))
    assert.equal(inventory.connection.port, config.daemonPort)
    assert.equal(inventory.connection.matchesConfigured, true)
    assert.deepEqual({ seats: inventory.seats, pods: inventory.pods }, { seats: [], pods: [] })
    check('native-empty-inventory', 'The reachable private daemon returns a verified empty roster, not an unavailable observation')
    browserStep = 'tui-console'
  }
  const consoleReview = await request('setup.prepare', { action: 'console', workspaceId: workspace.id, consoleSource: 'configured' })
  assert.equal(consoleReview.console.port, config.daemonPort); assert.equal(consoleReview.console.source, 'configured'); assert.equal(consoleReview.command.includes('--shared'), false); assert.match(consoleReview.command, /OPENRIG_NO_KERNEL=1/)
  const consoleReceipt = await request('setup.execute', { planId: consoleReview.id, workspaceId: workspace.id }); terminalId = consoleReceipt.terminalId
  await until(async () => { const screen = await orca(['terminal', 'read', '--terminal', terminalId, '--screen']); assert.match(JSON.stringify(screen.result), /(?:No.{0,20}rigs|Topology|For You|Mission Control|Steering)/i) })
  assert.equal((await stat(consoleReview.consoleRuntime)).isDirectory(), true)
  assert.deepEqual((await request('seats.list')).seats, [], 'Opening the TUI must not create kernel or agent registrations')
  await orca(['terminal', 'close', '--terminal', terminalId]); terminalId = null
  await until(async () => assert.rejects(stat(consoleReview.consoleRuntime), { code: 'ENOENT' }))
  assert.equal((await request('environment.scan')).daemon.status, 'reachable', 'Closing the TUI must preserve the daemon')
  check('tui-console', 'The reviewed configured CLI opened a real standalone rig tui in an Orca PTY for an empty no-kernel instance; opening/closing it created no seats and left the daemon running')
  if (piLiveReconnect) {
    browserStep = 'pi-live-reconnect'
    const { verifyReplacement } = await checkPiLiveReconnect({ root, config, rig, rigVersion: report.versions.openrig, workspace, orca, request, until, check, testDesktop })
    // Restore the actual CLI before exercising outage and restart; the launch shim cannot start a daemon.
    await request('config.save', config)
    const nativeHome = await realpath(rigEnv.OPENRIG_HOME)
    assert.equal(nativeHome, path.join(await realpath(root), 'data', 'instance'))
    await symlink(nativeHome, path.join(home, '.openrig'))
    const before = await request('pods.list', { source: 'configured' })
    assert.equal(before.seats.length, 1)
    assert.equal(before.seats[0].runtime, 'pi')
    assert.equal(before.seats[0].status, 'exited')
    const recordPath = path.join(nativeHome, 'daemon.json'), dbPath = path.join(nativeHome, 'openrig.sqlite')
    const record = await readFile(recordPath), { pid, port, db } = JSON.parse(record.toString('utf8'))
    assert.ok(Number.isSafeInteger(pid) && pid > 1)
    assert.equal(String(port), config.daemonPort)
    assert.equal(await realpath(db), dbPath)
    const database = await stat(dbPath)

    browserStep = 'stale-daemon-unavailable'
    await invoke(rig.file, [...rig.args, 'daemon', 'stop'], { env: rigEnv })
    await until(async () => {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      await assert.rejects(stat(recordPath), { code: 'ENOENT' })
      await daemonReservationReleased()
    })
    daemonStarted = false
    await writeFile(recordPath, record, { flag: 'wx', mode: 0o600 })
    assert.equal((await request('environment.scan')).daemon.status, 'unavailable')
    const offlineConfigured = await orca(['plugin', 'dev', 'request', stage, 'pods.list', '--data', JSON.stringify({ source: 'configured' })], true)
    assert.equal(offlineConfigured.ok, false)
    assert.equal(offlineConfigured.error?.code, 'plugin_request_failed')
    assert.match(offlineConfigured.error?.message || '', /Cannot read OpenRig seats/)
    const alternateHome = path.join(root, 'configured-instance')
    await mkdir(alternateHome)
    let alternatePort = String(await availablePort())
    while (alternatePort === config.daemonPort) alternatePort = String(await availablePort())
    const alternateConfig = configFrom({ ...config, instanceHome: alternateHome, daemonPort: alternatePort })
    await request('config.save', alternateConfig)
    const missingConfigured = await orca(['plugin', 'dev', 'request', stage, 'pods.list', '--data', JSON.stringify({ source: 'configured' })], true)
    assert.equal(missingConfigured.ok, false)
    assert.equal(missingConfigured.error?.code, 'plugin_request_failed')
    assert.match(missingConfigured.error?.message || '', /No readable daemon record exists/)
    const offlineTui = await orca(['plugin', 'dev', 'request', stage, 'pods.list', '--data', JSON.stringify({ source: 'tui' })], true)
    assert.equal(offlineTui.ok, false)
    assert.equal(offlineTui.error?.code, 'plugin_request_failed')
    assert.match(offlineTui.error?.message || '', /Cannot read OpenRig seats/)
    assert.deepEqual(await readFile(recordPath), record, 'Observation must not clean up stale native state')
    check('stale-daemon-unavailable', 'Both worker routes reject an offline daemon with a stale PID record instead of showing a verified empty roster; reads leave its record intact')

    browserStep = 'pi-seat-preserved-after-daemon-restart'
    const target = await request('instance.inspect', { source: 'tui' })
    assert.equal(target.status, 'startable', target.detail)
    assert.equal(target.databaseExists, true)
    const review = await request('setup.prepare', { action: 'start-daemon', workspaceId: workspace.id, daemonSource: 'tui', daemonKey: target.key })
    assert.equal(review.daemon.database, dbPath)
    assert.equal(review.daemon.port, config.daemonPort)
    assert.match(review.command, /--no-kernel/)
    daemonStarted = daemonStartPending = true
    await request('setup.execute', { planId: review.id, workspaceId: workspace.id })
    await until(async () => {
      const recovered = await request('pods.list', { source: 'tui' })
      assert.equal(recovered.connection.source, 'tui')
      assert.equal(recovered.connection.home, nativeHome)
      assert.equal(recovered.connection.port, config.daemonPort)
      assert.equal(recovered.connection.key, before.connection.key)
      assert.equal(recovered.connection.matchesConfigured, false)
      assert.deepEqual(recovered.pods, before.pods)
      assert.deepEqual(recovered.seats, before.seats)
      await daemonReservationReleased()
    })
    daemonStartPending = false
    const unstartedConfigured = await orca(['plugin', 'dev', 'request', stage, 'pods.list', '--data', JSON.stringify({ source: 'configured' })], true)
    assert.equal(unstartedConfigured.ok, false)
    assert.equal(unstartedConfigured.error?.code, 'plugin_request_failed')
    assert.match(unstartedConfigured.error?.message || '', /No readable daemon record exists/)
    const scan = await request('environment.scan')
    assert.equal(scan.daemon.status, 'unavailable')
    assert.equal(scan.config.instanceHome, alternateConfig.instanceHome)
    assert.equal(scan.config.daemonPort, alternateConfig.daemonPort)
    const reopenedDatabase = await stat(dbPath)
    assert.deepEqual([reopenedDatabase.dev, reopenedDatabase.ino], [database.dev, database.ino])
    await verifyReplacement()
    check('pi-seat-preserved-after-daemon-restart', 'The reviewed no-kernel start reopens the same DB, stopped Pi seat and committed resume file without changing routing or starting a seat')
    report.visual = 'native-panel-exercised'
    report.exitCode = 0
    break sandbox
  }
  const demo = await executePlan('example-demo', workspace.id)
  rigName = demo.plan.example.rigName
  fixtureStarted = true
  const demoSeats = await until(async () => {
    const data = await request('seats.list')
    const found = data.seats.filter(s => s.rigName === rigName && s.status === 'running')
    assert.equal(found.length, 2)
    return found
  })
  check('two-seats', 'Plugin-created Builder and Reviewer terminal seats are running')
  const inventory = await request('pods.list', { source: 'configured' })
  const observedPod = inventory.pods.find(p => p.rigId === demoSeats[0].rigId && p.namespace === 'dev')
  assert.ok(observedPod); assert.equal(observedPod.seatCount, 2); assert.equal(inventory.connection.matchesConfigured, true)
  const relations = await request('pods.edges', { source: 'configured', instanceKey: inventory.connection.key, podKey: observedPod.key })
  assert.equal(relations.status, 'complete'); assert.equal(relations.edges.length, 1); assert.equal(relations.edges[0].kind, 'delegates_to')
  check('native-relationships', 'Compact read-only native whoami observations resolve the terminal demo relationship without full graph, token or transcript requests')
  const reportBody = 'TOOLTIP_BODY_FIXTURE <script>window.tooltipInjected=true</script>\n' + '\uAC00🙂'.repeat(300)
  const audit = await fetch(`http://127.0.0.1:${config.daemonPort}/api/queue/outbox/record`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outboxId: `tooltip-fixture-${randomUUID()}`, senderSession: demoSeats[0].session, destinationSession: demoSeats[1].session, body: reportBody, tags: ['tooltip-fixture'] }) })
  assert.equal(audit.status, 201, 'Task-owned outbox audit fixture must record without sending terminal input')
  const reportPreview = await request('seat.report', { source: 'configured', instanceKey: inventory.connection.key, podKey: observedPod.key, seatKey: demoSeats[0].key })
  assert.equal(reportPreview.status, 'recorded'); assert.equal(reportPreview.truncated, true); assert.ok(reportPreview.previewBytes <= 500); assert.equal(Buffer.byteLength(reportPreview.preview), reportPreview.previewBytes)
  // Seed completed request evidence only in this proven task-owned SQLite instance. No queue
  // create/nudge or agent input is needed to test the read-only result-report projection.
  const dbPath = await realpath(path.join(config.root, 'instance', 'openrig.sqlite'))
  assert.ok(dbPath.startsWith((await realpath(root)) + path.sep), 'Refusing report fixtures outside the private test root')
  const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(dbPath)
  const userResult = 'RESULT_BODY_FIXTURE <script>window.reportInjected=true</script>\nFinal total: 500500. Independent check recorded.\n' + '\uAC00🙂'.repeat(2800), reportId = `qitem-report-fixture-${randomUUID()}`
  try {
    db.exec('PRAGMA busy_timeout=2000')
    const insert = db.prepare('INSERT INTO queue_items (qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,body,summary,resolution,closure_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?)'), stamp = new Date().toISOString()
    insert.run(reportId, stamp, stamp, 'user@external', demoSeats[0].session, 'done', 'routine', 'Original user calculation request', 'User requested calculation and independent review', userResult, 'no-follow-on')
    insert.run(`qitem-peer-fixture-${randomUUID()}`, stamp, stamp, demoSeats[1].session, demoSeats[0].session, 'done', 'routine', 'Internal peer handoff', 'Peer task, not a user report', 'INTERNAL_RESOLUTION_FIXTURE', 'no-follow-on')
  } finally { db.close() }
  const userReports = await request('user.reports', { source: 'configured', instanceKey: inventory.connection.key, podKey: observedPod.key, seatKey: demoSeats[0].key, sources: ['user@external', 'orca-gui@external'] })
  assert.equal(userReports.status, 'ready'); assert.equal(userReports.reports.length, 1); assert.equal(userReports.reports[0].id, reportId); assert.equal(userReports.reports[0].truncated, true); assert.ok(userReports.reports[0].bodyBytes <= 16384)
  assert.equal(JSON.stringify(userReports).includes('INTERNAL_RESOLUTION_FIXTURE'), false)
  observedPodFixture = { pod: observedPod, seats: inventory.seats.filter(s => s.rigId === observedPod.rigId && s.podId === observedPod.podId), observedAt: inventory.observedAt, relations, reportPreview, userReports }
  check('pod-inventory', 'Real CLI projected rig/pod identities for both terminal-only seats from the explicitly configured private instance')
  const stop = await request('setup.prepare', { action: 'stop-example', workspaceId: workspace.id, exampleId: demo.plan.example.id })
  await request('setup.execute', { planId: stop.id, workspaceId: workspace.id })
  await until(async () => {
    const data = await request('seats.list')
    assert.equal(data.seats.filter(s => s.rigName === rigName && s.status === 'running').length, 0)
  })
  fixtureStarted = false
  check('example-stopped', 'Explicit plugin stop action stops only the recorded terminal demo')
  const supportsFrozenLaunch = report.versions.openrig === OPENRIG_VERSION
  for (const provider of ['claude', 'codex']) {
    const template = await executePlan(`example-${provider}`, workspace.id)
    const directory = template.plan.example.directory
    await until(async () => { await readFile(path.join(directory, 'agents', 'reviewer', 'role.md'), 'utf8') })
    await invoke(rig.file, [...rig.args, 'spec', 'validate', template.plan.example.specPath, '--json'], { env: rigEnv })
    for (const role of ['builder', 'reviewer']) await invoke(rig.file, [...rig.args, 'agent', 'validate', path.join(directory, 'agents', role, 'agent.yaml')], { env: rigEnv })
    assert.equal((await request('seats.list')).seats.some(s => s.rigName === template.plan.example.rigName), false)
    const prepare = () => prepareLaunchReview(template.plan.example.specPath, path.join(directory, 'project'), { ...config, provider }, state.snapshot, { baseEnv: env })
    if (!supportsFrozenLaunch) {
      await assert.rejects(prepare, { code: 'unsupported_launch_review' })
      continue
    }
    const review = await prepare()
    assert.equal(review.display.seats.length, 2)
    assert.ok(review.display.seats.every(seat => seat.runtime === (provider === 'claude' ? 'claude-code' : 'codex')))
    assert.ok(review.display.unverified.length)
    const rolePath = path.join(directory, 'agents', 'builder', 'role.md')
    const original = await readFile(rolePath, 'utf8')
    await writeFile(rolePath, original + '\nChanged after review; must not change the archive.\n')
    const inspected = JSON.parse(await invoke(rig.file, [...rig.args, 'bundle', 'inspect', review.archive, '--json'], { env: rigEnv }).then(result => result.stdout))
    assert.equal(inspected.archiveHash, review.hash)
    assert.equal(inspected.integrityResult.passed, true)
    await writeFile(rolePath, original)
  }
  check('templates-validated', 'Both single-provider RigSpecs and all AgentSpecs validated by real OpenRig; no real agent seats launched')
  if (supportsFrozenLaunch) {
    check('frozen-launch-review', 'Real OpenRig froze both provider templates and displayed declarations/unknowns independently of mutable source files')
    const frozen = exampleBundle('demo', randomUUID().replaceAll('-', '').slice(0, 12), path.join(root, 'frozen-fixture'))
    await invoke('/bin/sh', ['-c', writeExampleCommand(process.execPath, frozen)])
    const frozenReview = await prepareLaunchReview(frozen.specPath, frozen.project, config, state.snapshot, { baseEnv: env })
    await stageLaunchProgram(frozenReview)
    frozenFixture = frozen.rigName
    const frozenOutput = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [frozenReview.programPath], { env: rigEnv, timeout: 120000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout))
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
      child.stdin.end('ACCEPT UNVERIFIED SETTINGS\nLAUNCH\n')
    })
    assert.match(frozenOutput, /FROZEN LAUNCH REVIEW/)
    await until(async () => assert.equal((await request('seats.list')).seats.filter(seat => seat.rigName === frozenFixture && seat.status === 'running').length, 2))
    await invoke(rig.file, [...rig.args, 'down', frozenFixture], { env: rigEnv }); frozenFixture = undefined
    check('frozen-terminal-launch', 'The frozen-bundle confirmation program previewed and launched two real terminal-only seats; no model runtime was used')
  } else {
    await assert.rejects(lstat(path.join(config.root, 'launches')), { code: 'ENOENT' })
    check('frozen-launch-version-guard', `OpenRig ${report.versions.openrig} validated both templates; frozen launch was refused before staging because it requires ${OPENRIG_VERSION}`)
  }
  // Reuse only the sandbox-owned DB, now exposed as its effective HOME's default TUI source.
  const nativeHome = path.dirname(dbPath), priorDb = await stat(dbPath)
  const beforeRestart = (await request('seats.list')).seats.map(s => s.key).sort()
  await invoke(rig.file, [...rig.args, 'daemon', 'stop'], { env: rigEnv }); daemonStarted = false
  await symlink(nativeHome, path.join(home, '.openrig'))
  const existing = await until(async () => {
    const target = await request('instance.inspect', { source: 'tui', tuiPort: config.daemonPort })
    assert.equal(target.status, 'startable', target.detail); return target
  })
  const daemonReview = await request('setup.prepare', { action: 'start-daemon', workspaceId: workspace.id, daemonSource: 'tui', daemonKey: existing.key, tuiPort: config.daemonPort })
  assert.equal(daemonReview.daemon.database, dbPath); assert.equal(daemonReview.daemon.port, config.daemonPort)
  daemonStarted = daemonStartPending = true // A terminal response may be ambiguous; cleanup still checks the owned home.
  await request('setup.execute', { planId: daemonReview.id, workspaceId: workspace.id })
  await until(async () => {
    const observed = await request('pods.list', { source: 'tui' })
    assert.equal(observed.connection.home, nativeHome); assert.equal(observed.connection.port, daemonReview.daemon.port); assert.deepEqual(observed.seats.map(s => s.key).sort(), beforeRestart)
    assert.equal(observed.seats.some(s => s.status === 'running'), false)
    await daemonReservationReleased()
  })
  daemonStartPending = false
  const afterRestart = await request('environment.scan'); assert.equal(afterRestart.config.instanceHome, config.instanceHome)
  assert.equal((await stat(dbPath)).ino, priorDb.ino)
  check('existing-daemon-start', 'Explicit default TUI selection started only the already-owned sandbox database on its reviewed port; same DB and registrations, no agents or routing change')
  const registered = (await orca(['plugin', 'list'])).result.plugins.find(p => p.pluginKey === 'local.openrig-for-orca')
  assert.deepEqual(registered.panels.map(p => p.id), ['openrig'])
  const preview = await startTopologyPreview(); previewServer = preview.server
  previewPage = (await orca(['tab', 'create', '--worktree', `path:${project}`, '--url', preview.url])).result.browserPageId
  const evaluate = async expression => JSON.parse((await orca(['eval', '--page', previewPage, '--expression', expression])).result.result)
  await orca(['viewport', '--page', previewPage, '--width', '1200', '--height', '1200'])
  await until(async () => assert.equal(await evaluate('JSON.stringify(document.querySelectorAll(\'[role="tab"]\').length)'), 3))
  await evaluate('JSON.stringify(document.getElementById("view-dashboard").click() || true)')
  assert.equal(await evaluate('JSON.stringify(document.querySelectorAll("#diagram svg").length)'), 0)
  assert.equal(await evaluate('JSON.stringify(document.getElementById("workspace-destination-control").parentElement.id)'), 'dashboard-destination')
  browserStep = 'topology-drilldown'
  await checkTopologyDrilldown(evaluate, until)
  check('topology-drilldown', 'Synthetic hub overview, nested mouse/keyboard drill-down, measured top-root geometry, history/camera, refresh/reorder, scoped SVG export, missing roots, instance changes and YAML edit guards')
  await evaluate(`(async()=>{const m=await import('/visualizer/app.mjs');m.displayPodSnapshot(${JSON.stringify(observedPodFixture.pod)},${JSON.stringify(observedPodFixture.seats)},${observedPodFixture.observedAt},${JSON.stringify(observedPodFixture.relations)});return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate('JSON.stringify(document.getElementById("edge-count").textContent)'), '1'))
  assert.equal(await evaluate('JSON.stringify([...document.querySelectorAll("#diagram path.flowchart-link")].filter(p=>parseFloat(getComputedStyle(p).strokeWidth)>0 && p.hasAttribute("marker-end")).length)'), 1)
  await evaluate(`(async()=>{const m=await import('/visualizer/app.mjs');m.displayPodSnapshot(${JSON.stringify(observedPodFixture.pod)},${JSON.stringify(observedPodFixture.seats)},${observedPodFixture.observedAt});return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate('JSON.stringify(document.getElementById("edge-count").textContent)'), '—'))
  await until(async () => assert.equal(await evaluate('JSON.stringify(document.querySelectorAll("#diagram g.node[role=button]").length)'), 2))
  assert.equal(await evaluate('JSON.stringify(!document.getElementById("dashboard-view").hidden && document.getElementById("preparation-view").hidden)'), true)
  await until(async () => assert.ok(await evaluate('JSON.stringify(document.querySelector("#diagram svg").getBoundingClientRect().width > 100)')))
  const nodeCenters = async () => evaluate('JSON.stringify([...document.querySelectorAll("#diagram g.node[role=button]")].map(n=>{const r=n.getBoundingClientRect();return {id:n.id,x:r.x+r.width/2,y:r.y+r.height/2}}).sort((a,b)=>Number(a.id.match(/agent_(\\d+)/)[1])-Number(b.id.match(/agent_(\\d+)/)[1])))')
  for (const direction of ['LR', 'TB']) {
    await evaluate(`(()=>{const d=document.getElementById('direction');d.value=${JSON.stringify(direction)};d.dispatchEvent(new Event('change',{bubbles:true}));return JSON.stringify(true)})()`)
    await until(async () => {
      assert.equal(await evaluate(`JSON.stringify(document.getElementById('mermaid-source').value.startsWith('flowchart ${direction}'))`), true)
      const centers = await nodeCenters(); assert.equal(centers.length, 2)
      const dx = centers[1].x - centers[0].x, dy = centers[1].y - centers[0].y
      assert.ok(direction === 'LR' ? dx > 20 && Math.abs(dy) < 2 : dy > 20 && Math.abs(dx) < 2, `Expected ${direction} node order; observed dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)}`)
    })
  }
  check('topology-layout', 'Disconnected inventory seats render in actual left-to-right and top-to-bottom coordinate order, not merely matching dropdown values')
  await evaluate(`(async()=>{const m=await import('/visualizer/app.mjs');m.displayPodSnapshot(${JSON.stringify(observedPodFixture.pod)},${JSON.stringify(observedPodFixture.seats)},${observedPodFixture.observedAt},${JSON.stringify(observedPodFixture.relations)});return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate('JSON.stringify(document.getElementById("edge-count").textContent)'), '1'))
  browserStep = 'hover-preview'
  const hoverKey = observedPodFixture.reportPreview.seatKey
  const hoverName = observedPodFixture.seats.find(s => s.key === hoverKey).logicalId
  const hoverNode = `[...document.querySelectorAll('#diagram [role=button]')].find(e=>e.getAttribute('aria-label')===${JSON.stringify('Inspect ' + hoverName)})`
  await evaluate(`(async()=>{const m=await import('/visualizer/app.mjs');m.setReportReader(async key=>key===${JSON.stringify(hoverKey)}?${JSON.stringify(observedPodFixture.reportPreview)}:{status:'none',detail:'Fixture: no record'});${hoverNode}.scrollIntoView({block:'center'});${hoverNode}.dispatchEvent(new MouseEvent('mouseenter'));return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(document.querySelector('#seat-report-tooltip pre')?.textContent===${JSON.stringify(observedPodFixture.reportPreview.preview)})`), true))
  await evaluate(`(()=>{document.getElementById('zoom-in').click();window.refreshSvg=document.querySelector('#diagram svg');window.refreshNode=${hoverNode};window.refreshWidth=window.refreshSvg.style.width;window.refreshSelected=document.getElementById('agent-name').textContent;return JSON.stringify(true)})()`)
  await evaluate(`(async()=>{const m=await import('/visualizer/app.mjs');m.displayPodSnapshot(${JSON.stringify(observedPodFixture.pod)},${JSON.stringify(observedPodFixture.seats)},${observedPodFixture.observedAt + 60000},${JSON.stringify({ ...observedPodFixture.relations, observedAt: observedPodFixture.observedAt + 60000 })},{seatsStale:false,relationsStale:false});return JSON.stringify(true)})()`)
  assert.equal(await evaluate(`JSON.stringify(window.refreshSvg===document.querySelector('#diagram svg') && window.refreshNode===${hoverNode} && window.refreshWidth===window.refreshSvg.style.width && window.refreshSelected===document.getElementById('agent-name').textContent && !document.getElementById('seat-report-tooltip').hidden)`), true)
  await evaluate(`(async()=>{const m=await import('/visualizer/app.mjs');m.updateObservationFreshness({seatsStale:true,relationsStale:true});return JSON.stringify(true)})()`)
  assert.equal(await evaluate('JSON.stringify(document.getElementById("topology-origin").textContent.includes("Stale") && window.refreshSvg===document.querySelector("#diagram svg"))'), true)
  check('refresh-render-stability', 'An unchanged observation preserves SVG/node identity, zoom, selection and an open tooltip; stale markers update without redrawing')
  browserStep = 'inert-html'
  assert.equal(await evaluate('JSON.stringify(document.querySelector("#seat-report-tooltip script")===null && window.tooltipInjected!==true)'), true)
  assert.equal(await evaluate('JSON.stringify(document.querySelector("#diagram svg").outerHTML.includes("TOOLTIP_BODY_FIXTURE"))'), false)
  assert.equal(await evaluate(`JSON.stringify(${hoverNode}.getAttribute('aria-describedby'))`), 'seat-report-tooltip')
  browserStep = 'mouseleave'
  await evaluate(`JSON.stringify(${hoverNode}.dispatchEvent(new MouseEvent('mouseleave')))`)
  assert.equal(await evaluate('JSON.stringify(document.getElementById("seat-report-tooltip").hidden)'), true)
  browserStep = 'keyboard-preview'
  // Background Chromium can update activeElement without a focus event. Exercise the renderer's
  // focus handler explicitly rather than fronting the app or taking the user's keyboard focus.
  await evaluate(`(()=>{const node=${hoverNode};node.scrollIntoView({block:'center'});node.focus();node.dispatchEvent(new FocusEvent('focus'));return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(document.querySelector('#seat-report-tooltip pre')?.textContent===${JSON.stringify(observedPodFixture.reportPreview.preview)})`), true))
  browserStep = 'escape'
  await evaluate(`JSON.stringify(${hoverNode}.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))`)
  assert.equal(await evaluate('JSON.stringify(document.getElementById("seat-report-tooltip").hidden)'), true)
  browserStep = 'selected-tooltip-dismissal'
  const dismissals = await evaluate(`(async()=>{
    const node=${hoverNode},m=await import('/visualizer/app.mjs'),record=${JSON.stringify(observedPodFixture.reportPreview)};
    const flush=async()=>{await Promise.resolve();await Promise.resolve()};
    node.dispatchEvent(new FocusEvent('focus'));await flush();node.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    const clickCloses=document.getElementById('seat-report-tooltip').hidden&&document.getElementById('agent-name').textContent===${JSON.stringify(hoverName)};
    node.focus();node.dispatchEvent(new FocusEvent('focus'));await flush();node.dispatchEvent(new MouseEvent('mouseleave'));
    const leaveWhileFocused=document.activeElement===node&&document.getElementById('seat-report-tooltip').hidden&&!node.hasAttribute('aria-describedby');
    let keyboardCloses=true;for(const key of ['Enter',' ']){node.dispatchEvent(new FocusEvent('focus'));await flush();node.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));keyboardCloses=keyboardCloses&&document.getElementById('seat-report-tooltip').hidden;}
    let finish;m.setReportReader(()=>new Promise(resolve=>{finish=resolve}));node.dispatchEvent(new MouseEvent('mouseenter'));node.dispatchEvent(new MouseEvent('click',{bubbles:true}));finish(record);await flush();
    const lateIgnored=document.getElementById('seat-report-tooltip').hidden&&!document.querySelector('#seat-report-tooltip pre');m.setReportReader(async()=>record);
    return JSON.stringify({clickCloses,leaveWhileFocused,keyboardCloses,lateIgnored});
  })()`)
  assert.deepEqual(dismissals, { clickCloses: true, leaveWhileFocused: true, keyboardCloses: true, lateIgnored: true })
  check('report-tooltip', 'Native UTF-8 hover/focus previews remain inert and outside SVG; click/Enter/Space and mouseleave (even while focused) dismiss immediately, and late reads cannot reopen them')
  browserStep = 'user-report-cards'
  await evaluate(`(async()=>{const m=await import('/visualizer/workspace.mjs');m.displayUserReportSnapshot(${JSON.stringify(observedPodFixture.userReports)});return JSON.stringify(true)})()`)
  assert.equal(await evaluate('JSON.stringify(document.querySelectorAll("#user-report-list article").length)'), 1)
  assert.equal(await evaluate('JSON.stringify(document.querySelector("#user-report-list script")===null && window.reportInjected!==true)'), true)
  assert.equal(await evaluate(`JSON.stringify(document.querySelector('#user-report-list pre').textContent===${JSON.stringify(observedPodFixture.userReports.reports[0].body)})`), true)
  assert.equal(await evaluate('JSON.stringify(document.querySelector("#diagram svg").outerHTML.includes("RESULT_BODY_FIXTURE"))'), false)
  await evaluate('JSON.stringify(document.querySelector("#user-report-list details").open=true)')
  await evaluate(`(async()=>{const m=await import('/visualizer/workspace.mjs');m.displayUserReportSnapshot(${JSON.stringify({ ...observedPodFixture.userReports, status: 'partial' })},'Read failed: older report snapshot');return JSON.stringify(true)})()`)
  assert.equal(await evaluate('JSON.stringify(!document.getElementById("user-report-error").hidden && document.getElementById("user-report-status").textContent.includes("older retained snapshot"))'), true)
  check('user-report-cards', 'Private native external-request resolutions render as inert bounded report cards with source IDs, plain original text, expansion and stale/error labels; peer tasks and SVG exports contain no report body')
  browserStep = 'user-report-controls'
  // The shipped controller and DOM handlers run against an isolated synthetic bridge.
  // This does not invoke the worker or launch agents; real Pi reconnect has its own lane above.
  const controlEnvironment = await request('environment.scan')
  const messageId = `qitem-orca-${'f'.repeat(32)}`, requestFixture = { id: messageId, ...messageRequest('Fixture-only message; never send', messageId) }
  const [demoPiSeat, demoFxSeat] = observedPodFixture.seats
  const piSeat = { ...demoPiSeat, runtime: 'pi', status: 'exited', lifecycle: 'exited', activity: 'unknown', attention: false }
  const fxSeat = { ...demoFxSeat, runtime: 'fx', status: 'running', lifecycle: 'running', activity: 'idle', attention: false }
  const codexSeat = { ...fxSeat, key: JSON.stringify([fxSeat.rigId, 'fixture-codex']), runtime: 'codex', logicalId: 'fixture-codex', session: 'fixture-codex@dev' }
  const liveSeats = [piSeat, fxSeat, codexSeat]
  const fxPreviewText = '<em>Fixture screen</em> · read only'
  const controlHtml = (await readFile(path.join(stage, 'src/visualizer/plugin.html'), 'utf8')).replace(/(src|href)="([^"]+)"/g, (_, attribute, value) => `${attribute}="${new URL(value, new URL('/visualizer/plugin.html', preview.url)).href}"`)
  await evaluate(`(()=>{
    const frame=document.createElement('iframe');frame.id='report-controls-fixture';frame.style.cssText='position:fixed;top:10px;left:10px;width:900px;height:900px;z-index:2000;background:white';document.body.append(frame);const d=frame.contentDocument;d.open();
    const catalog=${JSON.stringify(inventory)},reports=${JSON.stringify(observedPodFixture.userReports)},relations=${JSON.stringify(relations)},environment=${JSON.stringify(controlEnvironment)},consolePlan=${JSON.stringify(consoleReview)};const configuredConnection={...catalog.connection,source:'configured',home:'/fixture/configured-openrig',key:'9'.repeat(64)};catalog.connection.source='tui';
    window.reportControlProbe={calls:[],fail:false};const probe=window.reportControlProbe;
    const liveSeats=${JSON.stringify(liveSeats)}, livePodKey=${JSON.stringify(observedPodFixture.pod.key)};
    const liveInventory=()=>({
      seats:[...catalog.seats.filter(seat=>!liveSeats.some(live=>live.key===seat.key)),...liveSeats],
      pods:catalog.pods.map(pod=>pod.key===livePodKey?{...pod,seatCount:liveSeats.length}:pod)
    });
    const liveBatch=(id,events=[])=>({id,events,omittedHistory:false,skippedRecords:0,more:false,activity:'working'});
    frame.contentWindow.orca={plugin:{request:async(name,input)=>{probe.calls.push({name,input});if(name==='environment.scan')return environment;if(name==='examples.list')return {examples:[]};if(name==='pods.list'&&probe.offline)throw Error('Offline fixture');if(name==='instance.inspect'){const pending=input.source==='tui'&&!input.tuiPort;return {source:input.source,home:input.source==='tui'?'/fixture/.openrig':configuredConnection.home,port:pending?'':input.tuiPort||catalog.connection.port,portRequired:probe.offline&&input.source==='tui',key:(input.source==='configured'?'c':pending?'d':'e').repeat(64),status:probe.offline?(pending?'port-required':'startable'):'blocked',detail:pending?'Enter the exact local port':'Fixture status'};}if(name==='setup.prepare'&&input.action==='start-daemon')return {id:'fixture-daemon-start',action:'start-daemon',expires:Date.now()+60000,workspaceId:input.workspaceId,title:'Start selected daemon',source:'https://openrig.dev',command:'Fixture review --no-kernel',writes:[],warnings:[],daemon:{source:input.daemonSource,home:'/fixture/.openrig',port:input.tuiPort,database:'/fixture/.openrig/openrig.sqlite',cli:'/fixture/rig',node:'/fixture/node',version:'0.7.13'}};if(name==='pods.list'){
      const seats=probe.startFixture?catalog.seats.map(seat=>{
        const pi=seat.key===probe.startSeatKey, running=probe.messageFixture&&pi;
        return {...seat,runtime:pi?'pi':'modal-pi-middle',status:running?'running':'detached',lifecycle:running?'running':'detached',activity:running?'idle':'unknown',attention:false};
      }):catalog.seats;
      return {...catalog,...(probe.liveControlFixture?liveInventory():{seats}),connection:{...(input.source==='configured'?configuredConnection:catalog.connection),matchesConfigured:probe.startFixture?probe.routingMatches:catalog.connection.matchesConfigured}};
    }
    if(name==='pods.edges')return probe.liveControlFixture?{...relations,memberKeys:liveSeats.map(seat=>seat.key)}:relations;
    if(probe.liveControlFixture&&name==='pi-live.start'){
      if(probe.activeFollow||!/^[a-f0-9]{32}$/.test(input.id))throw Error('Invalid fixture follow ID');
      probe.activeFollow=input.id;
      return liveBatch(input.id,[{key:'fx-fixture-reply',kind:'assistant',title:'fx',text:'Completed Fx fixture turn'}]);
    }
    if(probe.liveControlFixture&&name==='pi-live.read'){
      if(input.id!==probe.activeFollow)throw Error('Fixture read must name the active follow');
      const batch=liveBatch(input.id);
      return input.preview===true?{...batch,terminal:{text:${JSON.stringify(fxPreviewText)},truncated:false}}:batch;
    }
    if(probe.liveControlFixture&&name==='pi-live.stop'){
      if(input.id!==probe.activeFollow)throw Error('Fixture stop must name the active follow');
      probe.activeFollow=null;return {stopped:true};
    }
    if(name==='seat.report')return {status:'none',detail:'Read-only fixture'};if(name==='setup.prepare'&&input.action==='send-message'){const seat=catalog.seats.find(s=>s.key===input.seatKey);return {id:'message-controls-fixture',action:'send-message',expires:Date.now()+60000,workspaceId:input.workspaceId,title:'Review fixture message',command:'Fixture review only; never send',source:'https://openrig.dev',writes:[],warnings:['Sending can invoke a model'],instruction:{key:seat.key,session:seat.session,runtime:'pi',text:input.message,completion:${JSON.stringify(requestFixture.completion)}},queueTask:{...${JSON.stringify(requestFixture)},destination:seat.session,key:seat.key,runtime:'pi',bodyFile:'/fixture/body.txt'}};}if(name==='setup.execute'&&input.planId==='message-controls-fixture')return {terminalId:'term_message_fixture',task:{id:${JSON.stringify(messageId)},destination:catalog.seats.find(s=>s.key===probe.startSeatKey).session,registration:'unverified',state:'unknown',detail:'Fixture-only request receipt'}};if(name==='task.check'&&input.id===${JSON.stringify(messageId)}){const body='Stored fixture answer <img src=x onerror=alert(1)>',bytes=new TextEncoder().encode(body).length;return {id:input.id,destination:catalog.seats.find(s=>s.key===probe.startSeatKey).session,registration:'verified',state:'done',detail:'Fixture stored result',resolution:{body,bytes,totalBytes:bytes,truncated:false}};}if(name==='setup.prepare'&&input.action==='launch-seat'){const seat=catalog.seats.find(s=>s.key===input.seatKey);if(!seat)throw Error('Unknown fixture seat');return {id:'seat-start-controls-fixture',action:'launch-seat',expires:Date.now()+60000,workspaceId:input.workspaceId,title:'Start selected fixture seat',command:'Fixture review only; no execution',source:'https://openrig.dev',writes:[],warnings:['Agent startup may invoke models'],seatLaunch:{...seat,runtime:'pi',status:'detached',lifecycle:'detached'}};}if(name==='setup.prepare'&&input.action==='console')return {...consolePlan,id:'tui-controls-fixture',expires:Date.now()+60000,workspaceId:input.workspaceId,console:{...consolePlan.console,...(input.consoleSource==='configured'?configuredConnection:catalog.connection)}};if(name==='user.reports')return probe.fail?{...reports,status:'unverified',reports:[]}:reports;throw Error('No mutation is available in the fixture bridge');}}};
    d.write(${JSON.stringify(controlHtml)});d.close();return JSON.stringify(true);
  })()`)
  const controlDoc = `document.getElementById('report-controls-fixture').contentDocument`
  await until(async () => assert.equal(await evaluate(`JSON.stringify(${controlDoc}.getElementById('scan-environment')?.disabled===false && ${controlDoc}.getElementById('dashboard-pod')?.options.length>1)`), true))
  await evaluate(`(()=>{const d=${controlDoc};d.getElementById('view-dashboard').click();const pod=d.getElementById('dashboard-pod');pod.value=${JSON.stringify(observedPodFixture.pod.key)};pod.dispatchEvent(new Event('change',{bubbles:true}));return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(${controlDoc}.getElementById('reporting-seat').options.length>1 && !${controlDoc}.getElementById('refresh-pods').disabled)`), true))
  assert.equal(await evaluate(`JSON.stringify(window.reportControlProbe.calls.filter(c=>c.name==='user.reports').length)`), 0)
  await evaluate(`(()=>{const d=${controlDoc},seat=d.getElementById('reporting-seat');seat.value=${JSON.stringify(observedPodFixture.userReports.seatKey)};seat.dispatchEvent(new Event('change',{bubbles:true}));d.getElementById('load-user-reports').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(${controlDoc}.querySelectorAll('#user-report-list article').length)`), 1))
  assert.deepEqual(await evaluate(`JSON.stringify(window.reportControlProbe.calls.find(c=>c.name==='user.reports').input)`), { source: 'tui', instanceKey: inventory.connection.key, podKey: observedPodFixture.pod.key, seatKey: observedPodFixture.userReports.seatKey, sources: ['user@external', 'orca-gui@external'] })
  await evaluate(`(()=>{const d=${controlDoc};d.querySelector('#user-report-list summary').click();window.reportControlProbe.body=d.querySelector('#user-report-list pre');d.getElementById('refresh-pods').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('refresh-pods').disabled)`), true))
  assert.equal(await evaluate(`JSON.stringify(${controlDoc}.querySelector('#user-report-list pre')===window.reportControlProbe.body && ${controlDoc}.querySelector('#user-report-list details').open && window.reportControlProbe.calls.filter(c=>c.name==='user.reports').length===1)`), true)
  await evaluate(`(()=>{const frame=document.getElementById('report-controls-fixture');frame.style.width='274px';frame.contentDocument.documentElement.classList.remove('light');frame.contentDocument.documentElement.classList.add('dark');return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(${controlDoc}.documentElement.clientWidth<=274 && ${controlDoc}.documentElement.scrollWidth<=${controlDoc}.documentElement.clientWidth+1 && ${controlDoc}.querySelector('#user-report-list details').open)`), true))
  await evaluate(`JSON.stringify((window.reportControlProbe.fail=true,${controlDoc}.getElementById('load-user-reports').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('user-report-error').hidden && ${controlDoc}.getElementById('user-report-status').textContent.includes('older retained snapshot'))`), true))
  assert.equal(await evaluate(`JSON.stringify(${controlDoc}.querySelector('#user-report-list pre')===window.reportControlProbe.body && ${controlDoc}.querySelector('#user-report-list details').open)`), true)
  await evaluate(`(()=>{const d=${controlDoc},input=d.getElementById('user-report-sources');input.value='peer@fixture';input.dispatchEvent(new Event('input',{bubbles:true}));d.getElementById('load-user-reports').click();return JSON.stringify(true)})()`)
  assert.equal(await evaluate(`JSON.stringify(${controlDoc}.querySelectorAll('#user-report-list pre').length===0 && window.reportControlProbe.calls.filter(c=>c.name==='user.reports').length===2 && window.reportControlProbe.calls.every(c=>['environment.scan','examples.list','pods.list','pods.edges','user.reports','seat.report','instance.inspect'].includes(c.name)))`), true)
  await evaluate(`JSON.stringify((${controlDoc}.getElementById('view-preparation').click(),true))`)
  assert.equal(await evaluate(`JSON.stringify(${controlDoc}.getElementById('open-selected-tui').disabled&&${controlDoc}.getElementById('open-tui-status').textContent.includes('Choose a local Orca workspace'))`), true)
  await evaluate(`(()=>{const d=${controlDoc},workspace=d.getElementById('plugin-workspace');workspace.value=${JSON.stringify(workspace.id)};workspace.dispatchEvent(new Event('change',{bubbles:true}));d.getElementById('open-selected-tui').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('plugin-review').hidden && ${controlDoc}.getElementById('review-target').textContent.includes(${JSON.stringify(consoleReview.console.home)}))`), true))
  const mostRecentConsole = () => evaluate(`JSON.stringify((()=>{const {action,consoleSource,instanceKey,workspaceId}=window.reportControlProbe.calls.filter(c=>c.name==='setup.prepare'&&c.input.action==='console').at(-1).input;return {action,consoleSource,instanceKey,workspaceId}})())`)
  assert.deepEqual(await mostRecentConsole(), { action: 'console', consoleSource: 'tui', instanceKey: inventory.connection.key, workspaceId: workspace.id })
  await evaluate(`(()=>{const d=${controlDoc};d.getElementById('cancel-operation').click();d.getElementById('go-dashboard').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(${controlDoc}.getElementById('pod-instance-source').value==='tui' && !${controlDoc}.getElementById('open-observed-tui').disabled)`), true))
  await evaluate(`JSON.stringify((${controlDoc}.getElementById('open-observed-tui').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('plugin-review').hidden)`), true))
  assert.deepEqual(await evaluate(`JSON.stringify((()=>{const c=window.reportControlProbe.calls.filter(c=>c.name==='setup.prepare').at(-1);return {source:c.input.consoleSource,key:c.input.instanceKey,workspaceId:c.input.workspaceId,executed:window.reportControlProbe.calls.some(c=>c.name==='setup.execute'||c.name==='config.save')};})())`), { source: 'tui', key: inventory.connection.key, workspaceId: workspace.id, executed: false })
  await evaluate(`(()=>{const d=${controlDoc};d.getElementById('cancel-operation').click();d.getElementById('change-instance').click();const select=d.getElementById('pod-instance-source');select.value='configured';select.dispatchEvent(new Event('change'));return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc};return !d.getElementById('preparation-view').hidden&&!d.getElementById('check-instance').disabled&&d.getElementById('dashboard-view').querySelector('#pod-instance-source')===null&&d.getElementById('tui-port-control').hidden&&!d.getElementById('open-selected-tui').disabled})())`), true))
  await evaluate(`JSON.stringify((${controlDoc}.getElementById('open-selected-tui').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('plugin-review').hidden && ${controlDoc}.getElementById('review-target').textContent.includes('/fixture/configured-openrig'))`), true))
  assert.deepEqual(await mostRecentConsole(), { action: 'console', consoleSource: 'configured', instanceKey: '9'.repeat(64), workspaceId: workspace.id })
  check('tui-controls', 'Preparation and Dashboard bind the same observed TUI instance, then Preparation binds a different configured home only after explicit selection')
  await evaluate(`(()=>{const d=${controlDoc},select=d.getElementById('pod-instance-source');d.getElementById('cancel-operation').click();window.reportControlProbe.offline=true;select.value='tui';select.dispatchEvent(new Event('change'));return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc};return !d.getElementById('tui-port-control').hidden&&d.querySelector('[data-operation="start-daemon"]').disabled&&d.getElementById('selected-instance').textContent.includes('/fixture/.openrig')&&d.getElementById('open-selected-tui').disabled&&d.getElementById('open-tui-status').textContent.includes('reachable')})())`), true))
  await evaluate(`(()=>{const d=${controlDoc},port=d.getElementById('tui-start-port');port.value='7433';port.dispatchEvent(new Event('input'));d.getElementById('check-instance').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.querySelector('[data-operation="start-daemon"]').disabled)`), true))
  await evaluate(`JSON.stringify((${controlDoc}.querySelector('[data-operation="start-daemon"]').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('plugin-review').hidden)`), true))
  assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc},calls=window.reportControlProbe.calls,review=calls.find(c=>c.name==='setup.prepare'&&c.input.action==='start-daemon');return review.input.daemonSource==='tui'&&review.input.tuiPort==='7433'&&review.input.daemonKey==='e'.repeat(64)&&calls.some(c=>c.name==='instance.inspect'&&c.input.source==='tui'&&c.input.tuiPort==='7433')&&d.getElementById('review-target').textContent.includes('/fixture/.openrig/openrig.sqlite')&&!calls.some(c=>['setup.execute','config.save','pods.connect'].includes(c.name));})())`), true)
  check('instance-controls', 'Single Preparation instance selector and Dashboard shortcut, offline default-home port entry, and reviewed exact home/port/DB with no execution or operation retargeting')
  await evaluate(`(()=>{const d=${controlDoc};d.getElementById('cancel-operation').click();window.reportControlProbe.offline=false;d.getElementById('go-dashboard').click();return JSON.stringify(true)})()`)
  await evaluate(`(()=>{const d=${controlDoc};d.getElementById('cancel-operation').click();window.reportControlProbe.startFixture=true;window.reportControlProbe.routingMatches=false;window.reportControlProbe.startSeatKey=${JSON.stringify(observedPodFixture.seats[0].key)};const workspace=d.getElementById('plugin-workspace');workspace.value='';workspace.dispatchEvent(new Event('change',{bubbles:true}));d.getElementById('refresh-pods').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('refresh-pods').disabled)`), true))
  await evaluate(`(()=>{const d=${controlDoc},pod=d.getElementById('dashboard-pod');pod.value=${JSON.stringify(observedPodFixture.pod.key)};pod.dispatchEvent(new Event('change',{bubbles:true}));return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('pod-start-controls').hidden && !${controlDoc}.getElementById('refresh-pods').disabled)`), true))
  assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc},panel=d.getElementById('pod-start-controls'),buttons=d.querySelectorAll('#seat-start-list button');return buttons.length===1&&buttons[0].disabled&&!d.getElementById('seat-start-connection').hidden&&d.getElementById('workspace-destination-control').parentElement.id==='seat-start-destination'&&Boolean(panel.compareDocumentPosition(d.getElementById('user-report-panel'))&4)&&d.getElementById('dashboard-view').firstElementChild===d.querySelector('.topology-scope')&&Boolean(d.getElementById('pi-live').compareDocumentPosition(panel)&4)&&d.documentElement.scrollWidth<=d.documentElement.clientWidth+1;})())`), true)
  await evaluate(`JSON.stringify((window.reportControlProbe.routingMatches=true,${controlDoc}.getElementById('refresh-pods').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('refresh-pods').disabled && ${controlDoc}.getElementById('seat-start-connection').hidden)`), true))
  assert.equal(await evaluate(`JSON.stringify(${controlDoc}.querySelector('#seat-start-list button').disabled)`), true, 'A result workspace is still required')
  await evaluate(`(()=>{const d=${controlDoc},workspace=d.getElementById('plugin-workspace');workspace.value=${JSON.stringify(workspace.id)};workspace.dispatchEvent(new Event('change',{bubbles:true}));d.querySelector('#seat-start-list button').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('plugin-review').hidden)`), true))
  assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc},call=window.reportControlProbe.calls.filter(c=>c.name==='setup.prepare').at(-1);return call.input.action==='launch-seat'&&call.input.seatKey===window.reportControlProbe.startSeatKey&&call.input.podKey===${JSON.stringify(observedPodFixture.pod.key)}&&call.input.instanceKey===${JSON.stringify(inventory.connection.key)}&&!d.getElementById('startup-consent').hidden&&!d.getElementById('startup-risk').checked&&d.getElementById('confirm-operation').disabled&&!window.reportControlProbe.calls.some(c=>c.name==='setup.execute'||c.name==='config.save'||c.name==='pods.connect');})())`), true)
  check('seat-start-controls', 'Pod selection exposes per-seat start reviews below the diagram and Live Agent, above reports, with visible routing/workspace prerequisites at 274px; unsupported runtimes have no start button and risk consent remains required; no agent or mutation was executed')
  browserStep = 'live-agent-controls'
  await evaluate(`(()=>{const d=${controlDoc};d.getElementById('cancel-operation').click();window.reportControlProbe.liveControlFixture=true;d.getElementById('refresh-pods').click();return JSON.stringify(true)})()`)
  await until(async () => assert.deepEqual(await evaluate(`JSON.stringify((()=>{
    const d=${controlDoc}, cards=[...d.querySelectorAll('#live-seats .seat-card')];
    return {
      seats:cards.map(card=>card.querySelector('.seat-activity').textContent.split('Runtime: ')[1]).sort(),
      openers:[...d.querySelectorAll('#live-seats button')].filter(button=>button.textContent.trim()==='Open Live Agent'||button.hasAttribute('data-live-seat'))
        .map(button=>({key:button.dataset.liveSeat,label:button.textContent.trim(),enabled:!button.disabled})).sort((a,b)=>a.key.localeCompare(b.key))
    };
  })())`), {
    seats: ['codex', 'fx', 'pi'],
    openers: [piSeat, fxSeat].map(seat => ({ key: seat.key, label: 'Open Live Agent', enabled: true })).sort((a, b) => a.key.localeCompare(b.key))
  }))
  for (const seat of [codexSeat, piSeat, fxSeat]) {
    const eligible = seat.runtime !== 'codex'
    await until(async () => assert.deepEqual(await evaluate(`JSON.stringify((()=>{
      const d=${controlDoc}, label=${JSON.stringify(`Inspect ${seat.logicalId}`)};
      const node=[...d.querySelectorAll('#diagram [role="button"]')].find(node=>node.getAttribute('aria-label')===label);
      node?.dispatchEvent(new MouseEvent('click',{bubbles:true}));
      const live=d.getElementById('topology-pi-live');
      return {runtime:d.getElementById('detail-runtime').textContent,visible:!live.hidden,key:live.hidden?null:live.dataset.liveSeat,enabled:!live.hidden&&!live.disabled};
    })())`), { runtime: seat.runtime, visible: eligible, key: eligible ? seat.key : null, enabled: eligible }))
  }
  assert.deepEqual(await evaluate(`JSON.stringify(window.reportControlProbe.calls.filter(call=>call.name.startsWith('pi-live.')))`), [], 'Selecting a seat must not start a follow')
  await evaluate(`JSON.stringify((${controlDoc}.getElementById('topology-pi-live').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify((()=>{
    const d=${controlDoc};
    return !d.getElementById('pi-live').hidden&&d.getElementById('pi-live-log').textContent.includes('Completed Fx fixture turn')&&/in progress/i.test(d.getElementById('pi-live-status').textContent);
  })())`), true))
  const startCalls = await evaluate(`JSON.stringify(window.reportControlProbe.calls.filter(call=>call.name==='pi-live.start'))`)
  assert.equal(startCalls.length, 1)
  const { id: followId, ...scope } = startCalls[0].input
  assert.match(followId, /^[a-f0-9]{32}$/)
  assert.deepEqual(scope, { runtime: 'fx', source: 'tui', instanceKey: inventory.connection.key, podKey: observedPodFixture.pod.key, seatKey: fxSeat.key, session: fxSeat.session })
  const previewToggle = `${controlDoc}.getElementById('fx-live-preview-toggle')`
  const readInputs = () => evaluate(`JSON.stringify(window.reportControlProbe.calls.filter(call=>call.name==='pi-live.read').map(call=>call.input))`)
  assert.equal(await evaluate(`JSON.stringify(!${previewToggle}.hidden&&${previewToggle}.getAttribute('aria-expanded')==='false')`), true)
  assert.equal((await readInputs()).some(input => input.preview === true), false, 'A collapsed preview must not request capture')
  await evaluate(`JSON.stringify((${previewToggle}.click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify((()=>{
    const out=${controlDoc}.getElementById('fx-live-preview-text');
    return ${previewToggle}.getAttribute('aria-expanded')==='true'&&out.textContent===${JSON.stringify(fxPreviewText)}&&!out.querySelector('em');
  })())`), true))
  assert.deepEqual((await readInputs()).find(input => input.preview === true), { id: followId, preview: true })
  const readsBeforeCollapse = await evaluate(`(()=>{
    const count=window.reportControlProbe.calls.filter(call=>call.name==='pi-live.read').length;
    ${previewToggle}.click();return JSON.stringify(count);
  })()`)
  await until(async () => {
    const reads = (await readInputs()).slice(readsBeforeCollapse)
    assert.ok(reads.length > 0, 'Ordinary polling must continue when the preview closes')
    assert.ok(reads.every(input => input.id === followId && input.preview !== true), 'Closed preview must stop requesting capture')
  })
  await evaluate(`JSON.stringify((${controlDoc}.getElementById('pi-live-close').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(${controlDoc}.getElementById('pi-live').hidden&&window.reportControlProbe.calls.some(call=>call.name==='pi-live.stop'&&call.input.id===${JSON.stringify(followId)}))`), true))
  check('live-agent-controls', 'The generated panel offers Live Agent on Pi and running Fx seat cards and topology, not Codex. A synthetic bridge verifies the exact Fx follow scope, activity, completed turn, opt-in plain-text preview and close; no worker or real Fx session was used')
  browserStep = 'messages-controls'
  await evaluate(`(()=>{const d=${controlDoc};window.reportControlProbe.liveControlFixture=false;window.reportControlProbe.messageFixture=true;window.reportControlProbe.messageNavigationCount=window.reportControlProbe.calls.length;d.getElementById('view-messages').click();const input=d.getElementById('instruction-text');input.value='Fixture-only message; never send';input.dispatchEvent(new Event('input',{bubbles:true}));return JSON.stringify(true)})()`)
  assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc};return d.querySelectorAll('[role="tab"]').length===3&&d.getElementById('view-messages').getAttribute('aria-selected')==='true'&&d.getElementById('dashboard-view').hidden&&!d.getElementById('messages-view').hidden&&d.getElementById('instruction-text').closest('[role="tabpanel"]').id==='messages-view'&&d.getElementById('task-body').closest('[role="tabpanel"]').id==='dashboard-view'&&d.getElementById('workspace-destination-control').parentElement.id==='messages-destination'&&d.getElementById('plugin-review').hidden&&window.reportControlProbe.calls.length===window.reportControlProbe.messageNavigationCount;})())`), true)
  await evaluate(`JSON.stringify((${controlDoc}.getElementById('messages-refresh').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('messages-refresh').disabled && [...${controlDoc}.getElementById('instruction-recipient').options].some(o=>o.value===window.reportControlProbe.startSeatKey&&!o.disabled))`), true))
  await evaluate(`(()=>{const d=${controlDoc},recipient=d.getElementById('instruction-recipient');recipient.value=window.reportControlProbe.startSeatKey;recipient.dispatchEvent(new Event('change',{bubbles:true}));const workspace=d.getElementById('plugin-workspace');workspace.value='';workspace.dispatchEvent(new Event('change',{bubbles:true}));return JSON.stringify(true)})()`)
  assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc};return d.querySelector('[data-operation="send-message"]').disabled&&d.getElementById('message-send-status').textContent.includes('workspace')&&d.getElementById('plugin-workspace-label').textContent.includes('required')&&d.getElementById('messages-destination').closest('#messages-actions')!==null;})())`), true)
  await evaluate(`(()=>{const d=${controlDoc},workspace=d.getElementById('plugin-workspace');workspace.value=${JSON.stringify(workspace.id)};workspace.dispatchEvent(new Event('change',{bubbles:true}));d.querySelector('[data-operation="send-message"]').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('plugin-review').hidden)`), true))
  assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc},call=window.reportControlProbe.calls.filter(c=>c.name==='setup.prepare').at(-1);return call.input.action==='send-message'&&call.input.seatKey===window.reportControlProbe.startSeatKey&&call.input.podKey===${JSON.stringify(observedPodFixture.pod.key)}&&call.input.instanceKey===${JSON.stringify(inventory.connection.key)}&&d.getElementById('review-content').textContent==='Fixture-only message; never send'&&!d.getElementById('review-effects').open&&d.getElementById('confirm-operation').textContent==='Send message'&&d.getElementById('review-essential').textContent.includes('model')&&!d.getElementById('review-response').hidden&&d.getElementById('review-response-instructions').textContent.includes('--resolution')&&d.getElementById('review-target').textContent.includes(${JSON.stringify(messageId)})&&!window.reportControlProbe.calls.some(c=>c.name==='setup.execute'&&c.input.planId==='message-controls-fixture');})())`), true)
  await evaluate(`(()=>{const d=${controlDoc};d.getElementById('view-dashboard').click();d.getElementById('view-preparation').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}));return JSON.stringify(true)})()`)
  assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc};return d.getElementById('view-messages').getAttribute('aria-selected')==='true'&&d.activeElement===d.getElementById('view-messages')&&d.getElementById('plugin-review').hidden&&d.getElementById('instruction-text').value==='Fixture-only message; never send'&&d.documentElement.scrollWidth<=d.documentElement.clientWidth+1;})())`), true)
  await evaluate(`(()=>{const d=${controlDoc};d.querySelector('[data-operation="send-message"]').click();return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('plugin-review').hidden)`), true))
  await evaluate(`JSON.stringify((${controlDoc}.getElementById('confirm-operation').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('plugin-task').hidden && !${controlDoc}.getElementById('check-task').disabled)`), true))
  assert.equal(await evaluate(`JSON.stringify(window.reportControlProbe.calls.filter(c=>c.name==='task.check').length)`), 0)
  await evaluate(`JSON.stringify((${controlDoc}.getElementById('check-task').click(),true))`)
  await until(async () => assert.equal(await evaluate(`JSON.stringify(!${controlDoc}.getElementById('task-resolution-card').hidden)`), true))
  assert.equal(await evaluate(`JSON.stringify((()=>{const d=${controlDoc};return d.getElementById('task-resolution').textContent==='Stored fixture answer <img src=x onerror=alert(1)>'&&d.querySelector('#task-resolution img')===null&&window.reportControlProbe.calls.filter(c=>c.name==='setup.execute'&&c.input.planId==='message-controls-fixture').length===1&&window.reportControlProbe.calls.filter(c=>c.name==='task.check').length===1;})())`), true)
  check('messages-controls', 'Three tabs preserve drafts/scope and explicit workspace prerequisites; message reviews carry a Native request ID and short completion guidance, one simulated confirmation yields a request receipt, and an explicit check renders the stored reply as inert text. No actual request or model was invoked')
  await evaluate(`JSON.stringify((document.getElementById('report-controls-fixture').remove(),delete window.reportControlProbe,true))`)
  check('user-report-controls', 'Shipped browser controls select exact context and load only on click; expanded text survives roster refresh/failure and 274px dark layout without horizontal overflow, clears on source edits, and uses a read-only fixture bridge')
  await evaluate(`(()=>{const frame=document.createElement('iframe');frame.id='visibility-fixture';frame.src='/visualizer/plugin.html';frame.style.cssText='position:fixed;top:10px;left:10px;width:500px;height:300px;z-index:2000;background:white';document.body.append(frame);return JSON.stringify(true)})()`)
  await until(async () => assert.equal(await evaluate('JSON.stringify(document.getElementById("visibility-fixture").contentDocument?.readyState === "complete")'), true))
  await evaluate(`(async()=>{const m=await import('/visualizer/workspace.mjs');const frame=document.getElementById('visibility-fixture'),w=frame.contentWindow;window.visibilitySamples=[];window.visibilityProbe=m.watchPanelVisibility({document:w.document,window:w,IntersectionObserver:w.IntersectionObserver,changed:(visible,known)=>window.visibilitySamples.push({visible,known})});return JSON.stringify(true)})()`)
  await evaluate('JSON.stringify(document.getElementById("visibility-fixture").style.display="none")')
  await until(async () => assert.equal(await evaluate('JSON.stringify(window.visibilitySamples.at(-1)?.visible===false && window.visibilitySamples.at(-1)?.known===true)'), true))
  await evaluate('JSON.stringify(document.getElementById("visibility-fixture").style.display="")')
  await evaluate('JSON.stringify(document.getElementById("visibility-fixture").style.visibility="hidden")')
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(await evaluate('JSON.stringify(window.visibilitySamples.at(-1)?.visible===false)'), true)
  await evaluate('(()=>{window.visibilityProbe.dispose();document.getElementById("visibility-fixture").remove();return JSON.stringify(true)})()')
  check('refresh-visibility', 'The HTML visibility gate conservatively pauses a same-origin frame hidden with display:none or visibility:hidden; no private Orca event is assumed')
  const inspected = observedPodFixture.seats[1].logicalId
  await evaluate(`JSON.stringify([...document.querySelectorAll('#diagram [role=button]')].find(e=>e.getAttribute('aria-label')===${JSON.stringify('Inspect ' + observedPodFixture.seats[1].logicalId)}).dispatchEvent(new MouseEvent('click',{bubbles:true})))`)
  assert.equal(await evaluate('JSON.stringify(document.getElementById("agent-name").textContent)'), inspected)
  const dashboardShot = await orca(['screenshot', '--page', previewPage])
  await copyFile(dashboardShot.result.path, path.join(root, 'dashboard-preview.png'))
  await evaluate('(()=>{document.getElementById("yaml-tools").open=true;const source=document.getElementById("yaml-source");source.value+="\\n# retained across internal views";source.dispatchEvent(new Event("input",{bubbles:true}));return JSON.stringify(true)})()')
  assert.equal(await evaluate('JSON.stringify(document.getElementById("declaration-mode-note").hidden)'), false)
  await evaluate('JSON.stringify(document.getElementById("view-preparation").click() || true)')
  await evaluate('(()=>{const button=document.getElementById("example-next");button.closest("details").open=true;button.click();return JSON.stringify(true)})()')
  assert.match(await evaluate('JSON.stringify(document.getElementById("example-step-count").textContent)'), /^Step 2 /)
  assert.equal(await evaluate('JSON.stringify(document.getElementById("workspace-destination-control").parentElement.id)'), 'preparation-destination')
  assert.equal(await evaluate('JSON.stringify(document.getElementById("yaml-source").value.endsWith("# retained across internal views"))'), true)
  assert.equal(await evaluate('JSON.stringify([...document.querySelectorAll("[data-operation]")].every(button=>button.disabled))'), true)
  const preparationShot = await orca(['screenshot', '--page', previewPage])
  await copyFile(preparationShot.result.path, path.join(root, 'preparation-preview.png'))
  await orca(['tab', 'close', '--page', previewPage]); previewPage = undefined
  previewServer.closeAllConnections(); await new Promise(resolve => previewServer.close(resolve)); previewServer = undefined
  await orca(['plugin', 'open', 'local.openrig-for-orca', '--panel', 'openrig'])
  for (const [theme, width] of [['light', '440'], ['dark', '320']]) {
    const shot = await orca(['plugin', 'shot', 'local.openrig-for-orca', '--panel', 'openrig', '--theme', theme, '--width', width, '--out', path.join(root, `openrig-${theme}.png`)])
    assert.deepEqual(shot.result.errors, [])
    assert.equal(shot.result.pendingRequests || 0, 0)
  }
  report.visual = 'captured-seeded-profile'
  check('unified-panel', 'One native HTML panel captured in light/dark; its three-view navigation, inline diagram selection and internal walkthrough exercised in the isolated browser without a worker bridge')
  if (keep) console.log('Keeping this disposable daemon and plugin loaded for manual inspection.')
  report.exitCode = 0
} catch (error) {
  report.error = `${browserStep ? `${browserStep}: ` : ''}${formatSandboxError(error)}`
  if (previewPage) try {
    const inspected = await orca(['eval', '--page', previewPage, '--expression', 'JSON.stringify({hidden:document.getElementById("seat-report-tooltip")?.hidden,hasPre:!!document.querySelector("#seat-report-tooltip pre"),labels:[...document.querySelectorAll("#seat-report-tooltip strong,#seat-report-tooltip p")].map(e=>e.textContent),nodeCount:document.querySelectorAll("#diagram g.node[role=button]").length})'])
    report.tooltipDiagnostic = JSON.parse(inspected.result.result)
  } catch { /* Diagnostics never read a report body or prevent cleanup. */ }
  report.exitCode = 1
  process.exitCode = 1
} finally {
  if (!keep) {
    const cleanup = async (label, task) => {
      try { await task() } catch (error) { report.warnings.push(`Cleanup ${label}: ${error.message}`); process.exitCode = 1 }
    }
    if (previewPage) await cleanup('preview page', () => orca(['tab', 'close', '--page', previewPage]))
    if (previewServer) await cleanup('preview server', async () => { previewServer.closeAllConnections(); await new Promise(resolve => previewServer.close(resolve)) })
    if (terminalId) await cleanup('standalone TUI terminal', () => orca(['terminal', 'close', '--terminal', terminalId]))
    if (frozenFixture && rig) await cleanup('frozen fixture', () => invoke(rig.file, [...rig.args, 'down', frozenFixture], { env: rigEnv }))
    if (fixtureStarted && rig) await cleanup('fixture', () => invoke(rig.file, [...rig.args, 'down', rigName], { env: rigEnv }))
    const stopDaemon = () => cleanup('daemon', async () => {
      const native = (verb, options = {}) => invoke(rig.file, [...rig.args, 'daemon', verb], { env: rigEnv, ...options })
      const status = async () => (await native('status', { timeout: 3000 })).stdout.trim()
      const unlocked = daemonReservationReleased
      if (daemonStartPending) await cleanup('pending daemon reservation', async () => {
        try { await until(unlocked, 15_000) } catch { await recoverUnpublishedDaemon() }
      })
      const reservation = daemonStartPending ? await lstat(path.join(rigEnv.OPENRIG_HOME, 'daemon-start.lock')).catch(error => { if (error.code !== 'ENOENT') throw error }) : null
      await cleanup('native daemon stop', () => native('stop'))
      if (piLiveReconnect && !daemonStartPending) await until(async () => {
        assert.equal(await status(), 'Daemon stopped')
        await unlocked()
      }, 10000)
      if (daemonStartPending) {
        let lateStopAttempts = 0, lateStopDispatched = false
        const stopped = () => until(async () => {
          const observed = await status()
          const record = /^Daemon running on port /.test(observed) && await lstat(path.join(rigEnv.OPENRIG_HOME, 'daemon.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
          if (!lateStopDispatched && lateStopAttempts < 2 && record) {
            lateStopAttempts++
            try { await native('stop'); lateStopDispatched = true } catch (error) {
              // Only a known spawn-resource failure is safe to retry; a timed-out stop may be in progress.
              lateStopDispatched = !['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM'].includes(error.code)
              throw error
            }
          }
          assert.equal(observed, 'Daemon stopped'); await unlocked()
        }, 10_000)
        try { await stopped() } catch (error) {
          if (!reservation) throw error
          await recoverUnpublishedDaemon(reservation)
          await stopped()
        }
      }
    })
    if (daemonStarted && rig && !daemonStartPending) await stopDaemon()
    if (loaded) await cleanup('plugin', () => orca(['plugin', 'dev', 'unload', stage]))
    if (runtimePid) for (const workspacePath of ownedWorkspacePaths) {
      await cleanup('sandbox terminals', () => orca(['terminal', 'close', '--worktree', `path:${workspacePath}`, '--all']))
    }
    // Orca's terminal host intentionally outlives its desktop. Stop only PIDs whose command
    // independently proves ownership by this disposable profile, never a shared/user daemon.
    const stopOwned = async pid => {
      const canonical = await realpath(root)
      const owned = async () => {
        const exitDeadline = Date.now() + 5000
        for (;;) {
          let current
          try { current = (await invoke('ps', ['-p', String(pid), '-o', 'stat=,command='])).stdout } catch (error) {
            if (error.code === 1 && !String(error.stdout || '').trim() && !String(error.stderr || '').trim() && !error.killed) return false
            throw new Error(`Cannot inspect process ${pid}; termination remains unverified`)
          }
          const state = processSampleState(current, [root, canonical])
          if (state === 'gone') return false
          if (state === 'owned') return true
          // macOS can briefly report '?E (Orca)' after exit begins and argv disappears.
          // Observe that transition; never signal an unreadable or potentially reused PID.
          if (state === 'exiting' && Date.now() < exitDeadline) {
            await new Promise(resolve => setTimeout(resolve, 100)); continue
          }
          throw new Error(`Process ${pid} ownership could not be proven; no signal sent`)
        }
      }
      if (!await owned()) return
      process.kill(pid, 'SIGTERM')
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        if (!await owned()) return
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      // A disposable terminal host can deliberately survive desktop shutdown. Only after
      // closing this fresh profile's terminals and re-proving its identity may we force it off.
      if (await owned()) {
        process.kill(pid, 'SIGKILL')
        await until(async () => assert.equal(await owned(), false), 5000)
      }
    }
    if (runtimePid) await cleanup('sandbox desktop', () => stopOwned(runtimePid))
    if (testDesktop) await cleanup('Live Pi test desktop', () => testDesktop.close())
    const daemonDir = path.join(root, 'orca', 'daemon')
    try {
      for (const file of await readdir(daemonDir)) {
        if (!/^daemon-v\d+\.pid$/.test(file)) continue
        const record = JSON.parse(await readFile(path.join(daemonDir, file), 'utf8'))
        if (Number.isSafeInteger(record.pid) && record.pid > 1) await cleanup('sandbox terminal host', () => stopOwned(record.pid))
      }
    } catch (error) { if (error.code !== 'ENOENT') { report.warnings.push(`Terminal-host cleanup: ${error.message}`); process.exitCode = 1 } }
    // An ambiguous dispatch can still have terminal creation in flight after unload or
    // a terminal-close snapshot. Finish shutting down the isolated profile and its
    // terminal hosts before the final native stop and status check.
    if (daemonStarted && rig && daemonStartPending) await stopDaemon()
    if (process.exitCode) report.exitCode = 1
    else check('cleanup-complete', 'Fixture, daemon, plugin, terminals and profile-owned desktop/terminal-host processes cleaned up')
  }
  if (piLiveReconnect && report.exitCode === 0) {
    try { assertPiReconnectReport(report) }
    catch (error) { report.error = formatSandboxError(error); report.exitCode = 1; process.exitCode = 1 }
  }
  if (output) {
    await mkdir(artifactDirectory, { recursive: true })
    for (const file of ['openrig-light.png', 'openrig-dark.png', 'dashboard-preview.png', 'preparation-preview.png']) {
      try { await copyFile(path.join(root, file), path.join(artifactDirectory, file)) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
  await writeFile(path.join(artifactDirectory, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
}
