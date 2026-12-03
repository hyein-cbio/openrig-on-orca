import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, mkdir, readFile, realpath, rename, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readPiIdentity } from '../src/pi-session-native.mjs'
import { instanceDirectory } from '../src/runtime.mjs'
import { readLivePiPanel } from './pi-live-browser-state.mjs'

const plugin = 'local.openrig-for-orca'
const guestSelector = '[data-plugin-panel-surface] webview[title="OpenRig for Orca"]'
const probeName = 'test.pi-live.reconnect-probe'
const setupGateMs = 15000
const isAbortError = (error, signal) => Boolean(signal?.aborted && (
  error === signal.reason || error?.cause === signal.reason || error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
))

export async function runReconnectGate(steps, {
  timeoutMs = setupGateMs,
  intervalMs = 200,
  expiredMessage = 'Reconnect setup deadline expired before verification and release',
  now = Date.now,
  wait = delay,
  createSignal = ms => AbortSignal.timeout(ms)
} = {}) {
  const deadline = now() + timeoutMs
  const remaining = () => {
    const ms = deadline - now()
    assert.ok(ms > 0, expiredMessage)
    return ms
  }
  const signal = createSignal(remaining())
  const untilGate = async verify => {
    let last
    for (;;) {
      if (signal.aborted || now() >= deadline) throw last ?? signal.reason ?? new Error(expiredMessage)
      try { await verify() } catch (error) {
        if (isAbortError(error, signal)) throw last ?? error
        last = error
        if (signal.aborted) throw last
        const waitMs = deadline - now()
        if (waitMs <= 0) throw last
        try { await wait(Math.min(intervalMs, waitMs), undefined, { signal }) } catch (waitError) {
          throw last ?? waitError
        }
        continue
      }
      if (signal.aborted || now() >= deadline) throw signal.reason ?? new Error(expiredMessage)
      return
    }
  }
  let currentStep = 'initializing reconnect setup gate'
  const step = async (label, task) => {
    currentStep = label
    return await task()
  }
  try {
    return await steps({ deadline, signal, remaining, untilGate, step })
  } catch (error) {
    if (signal.aborted || now() >= deadline) {
      const detail = error instanceof Error && error.message === expiredMessage ? '' : `: ${String(error)}`
      throw new Error(`${expiredMessage} while ${currentStep}${detail}`, { cause: error })
    }
    throw error
  }
}

export async function instrumentReconnectWorker(stage) {
  // Wrap only the disposable stage, using the public worker API rather than webview IPC.
  const worker = path.join(stage, 'src', 'worker.ts')
  await rename(worker, path.join(stage, 'src', 'reconnect-original-worker.ts'))
  await writeFile(worker, `import { once } from 'node:events'
import activate from './reconnect-original-worker'

const observed = new Set(['pi-live.start', 'pi-live.read', 'pi-live.stop', 'setup.prepare', 'setup.execute'])
export default function (orca) {
  const calls = [], stopReplies = []
  let observing = false, gate
  orca.panels.handle(${JSON.stringify(probeName)}, ({ action, deadline }) => {
    if (action === 'release') {
      if (!gate?.pending || gate.pending.aborted || Date.now() >= gate.deadline) throw new Error('Reconnect setup gate is not pending or has expired')
      gate.pending = undefined // Acknowledge at most one release while the setup request is still live.
      gate.events.dispatchEvent(new Event('release'))
      return { released: true }
    }
    if (action === 'begin' && !observing) observing = true
    else if (action === 'arm' && observing && !gate) {
      const remaining = deadline - Date.now()
      if (!Number.isSafeInteger(deadline) || remaining <= 0 || remaining > ${setupGateMs}) throw new Error('Invalid or expired reconnect setup deadline')
      gate = { deadline, events: new EventTarget() }
    } else if (action !== 'snapshot') throw new Error('Invalid reconnect probe state')
    return { calls, stopReplies }
  })
  activate({ ...orca, panels: { ...orca.panels, handle(name, handler) {
    if (!observed.has(name)) return orca.panels.handle(name, handler)
    return orca.panels.handle(name, async (input, context) => {
      const capture = observing
      if (capture) {
        if (calls.length >= 256) throw new Error('Reconnect probe exceeded its call budget')
        calls.push({ name, input })
      }
      if (capture && name === 'setup.execute' && gate) {
        try {
          const remaining = gate.deadline - Date.now()
          if (remaining <= 0) throw new Error('Reconnect setup gate expired before dispatch')
          const signal = AbortSignal.any([context.signal, AbortSignal.timeout(remaining)])
          signal.throwIfAborted()
          gate.pending = signal
          await once(gate.events, 'release', { signal })
        } finally { gate = undefined }
      }
      const output = await handler(input, context)
      if (capture && name === 'pi-live.stop') stopReplies.push({ id: input.id, stopped: output?.stopped === true })
      return output
    })
  } } })
}
`, { flag: 'wx', mode: 0o600 })
}

export function launchTestDesktop(executable, env) {
  // Chromium reads fd 3 and writes fd 4. Neither pipe is addressable by another local user.
  const desktop = spawn(executable, [`--user-data-dir=${env.ORCA_USER_DATA_PATH}`, '--remote-debugging-pipe',
    '--password-store=basic', '--use-mock-keychain'], { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  const cdp = desktop.stdio[3] && desktop.stdio[4] ? devToolsPipe(desktop.stdio[3], desktop.stdio[4]) : null
  let failure
  desktop.on('error', error => { failure = error })
  const assertRunning = () => {
    if (failure) throw failure
    assert.equal(desktop.exitCode, null, 'The disposable Orca desktop exited before the test. Check the display and app executable.')
    assert.equal(desktop.signalCode, null, 'The disposable Orca desktop was terminated')
  }
  return {
    pid: desktop.pid,
    assertRunning,
    connectPanel: () => {
      assertRunning()
      assert.ok(cdp, 'Could not create private Orca DevTools pipes')
      return connectPanel(cdp)
    },
    async close() {
      const controller = new AbortController()
      try {
        if (!desktop.pid || desktop.exitCode !== null || desktop.signalCode !== null) return
        const exited = once(desktop, 'exit', { signal: controller.signal })
        desktop.kill('SIGTERM')
        if (await Promise.race([exited.then(() => true), delay(3000, false, { ref: false })])) return
        desktop.kill('SIGKILL')
        await Promise.race([exited, delay(5000, undefined, { ref: false }).then(() => { throw new Error('The disposable Orca desktop did not exit') })])
      } finally { controller.abort(); cdp?.close() }
    }
  }
}

export function devToolsPipe(input, output) {
  let sequence = 0, pending = '', failure
  const calls = new Map()
  const close = () => {
    failure ||= new Error('Orca DevTools pipe closed')
    for (const call of calls.values()) call.reject(failure)
    input.destroy(); output.destroy()
  }
  for (const stream of [input, output]) {
    stream.on('error', close)
    stream.on('close', close)
  }
  output.setEncoding('utf8').on('data', chunk => {
    pending += chunk
    let delimiter
    try {
      while ((delimiter = pending.indexOf('\0')) !== -1) {
        assert.ok(delimiter <= 1024 * 1024, 'Orca DevTools reply exceeds the test limit')
        const message = JSON.parse(pending.slice(0, delimiter))
        pending = pending.slice(delimiter + 1)
        const call = calls.get(message.id)
        if (!call) continue
        if (message.error) call.reject(new Error(message.error.message))
        else call.resolve(message.result)
      }
      assert.ok(pending.length <= 1024 * 1024, 'Orca DevTools reply exceeds the test limit')
    } catch (error) { failure = error; close() }
  })
  return {
    async request(method, params = {}, { sessionId, signal } = {}) {
      signal?.throwIfAborted()
      if (failure) throw failure
      const id = ++sequence
      let timeout, abort
      try {
        return await new Promise((resolve, reject) => {
          abort = () => reject(signal.reason)
          signal?.addEventListener('abort', abort, { once: true })
          calls.set(id, { resolve, reject })
          timeout = setTimeout(() => reject(new Error(`Orca DevTools timed out: ${method}`)), 5000)
          input.write(JSON.stringify({ id, method, params, sessionId }) + '\0')
        })
      } finally {
        signal?.removeEventListener('abort', abort)
        clearTimeout(timeout); calls.delete(id) // Ignore late replies after cancellation.
      }
    },
    close
  }
}

async function connectPanel(cdp) {
  const { targetInfos } = await cdp.request('Target.getTargets')
  const pages = targetInfos.filter(target => target.type === 'page' && /^file:/.test(target.url))
  assert.equal(pages.length, 1, 'Expected one Orca desktop renderer target')
  const { sessionId } = await cdp.request('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true })
  return {
    async evaluate(expression, signal) {
      const reply = await cdp.request('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, { sessionId, signal })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || 'Orca renderer evaluation failed')
      return reply.result.value
    },
    close: () => cdp.request('Target.detachFromTarget', { sessionId }).catch(() => {})
  }
}

const record = (type, fields) => JSON.stringify({ type, ...fields }) + '\n'
const entry = content => record('message', { message: { role: 'user', content } })

async function seedPiFixture(root, config, rig, workspace) {
  const home = await realpath(instanceDirectory(config))
  assert.equal(home, path.join(await realpath(root), 'data', 'instance'))
  const dbPath = path.join(home, 'openrig.sqlite')
  const daemon = JSON.parse(await readFile(path.join(home, 'daemon.json'), 'utf8'))
  assert.equal(await realpath(daemon.db), dbPath)
  assert.equal(String(daemon.port), config.daemonPort)
  assert.equal(await realpath(dbPath), dbPath)
  const before = await stat(dbPath)
  const rigId = 'pi-fixture-rig', logicalId = 'dev.leader', podId = 'pi-fixture-pod', nodeId = 'pi-fixture-node'
  const occupant = 'pi-fixture-occupant', session = `leader@pi-${randomUUID().slice(0, 8)}`
  const state = path.join(home, 'state', 'pi', session), sessions = path.join(state, 'sessions')
  const exact = path.join(sessions, '01-exact.jsonl'), decoy = path.join(sessions, '99-newer.jsonl')
  const replacement = path.join(sessions, '02-replacement.jsonl')
  const marker = { exact: 'Exact SQLite session', review: 'Appended during seat review', hidden: 'Appended while Dashboard was hidden',
    decoy: 'Ineligible newer sibling', replacement: 'SQLite-authorized replacement' }
  const replacementContent = record('session', { version: 3, id: 'replacement' }) + entry(marker.replacement)
  const resultMarker = `PI_RECONNECT_FIXTURE_${randomUUID().replaceAll('-', '')}`
  const launchReceipt = path.join(root, 'pi-fixture-launch.json')
  let replacementRunner = null
  const setRunner = async (sessionFile, sessionId) => {
    const runner = { ready: true, launchId: randomUUID(), sessionFile, sessionId }
    await writeFile(path.join(state, 'runner-state.json'), JSON.stringify(runner))
    return runner
  }
  await mkdir(sessions, { recursive: true })
  await writeFile(exact, record('session', { version: 3, id: 'exact' }) + entry(marker.exact))
  await writeFile(decoy, record('session', { version: 3, id: 'newer' }) + entry(marker.decoy))
  const newer = new Date(Date.now() + 30000)
  await utimes(decoy, newer, newer)
  await setRunner(exact, 'exact')

  let packageFile
  for (let dir = path.dirname(await realpath(config.rigPath)); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'package.json')
    try {
      if (JSON.parse(await readFile(candidate, 'utf8')).name === '@openrig/cli') { packageFile = candidate; break }
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  assert.ok(packageFile, 'Use the npm-installed OpenRig executable with its SQLite binding')
  const require = createRequire(packageFile), Database = require('better-sqlite3')
  const shim = path.join(root, 'pi-test-cli'), rigPath = path.join(shim, 'rig.mjs')
  await mkdir(path.join(shim, 'node_modules'), { recursive: true })
  await symlink(path.dirname(require.resolve('better-sqlite3/package.json')), path.join(shim, 'node_modules', 'better-sqlite3'))
  await writeFile(path.join(shim, 'package.json'), JSON.stringify({ name: '@openrig/cli', type: 'module' }))
  const launchArgs = ['launch', '--json', '--', rigId, logicalId]
  // The real worker prepares and dispatches its normal command to a real Orca PTY.
  // This private CLI only forwards version/roster reads. It cannot launch Pi.
  await writeFile(rigPath, `import { spawnSync } from 'node:child_process'
import { realpathSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (realpathSync(process.env.OPENRIG_HOME) !== ${JSON.stringify(home)} || process.env.OPENRIG_URL !== ${JSON.stringify(`http://127.0.0.1:${config.daemonPort}`)}) throw new Error('Unexpected fixture instance')
if (args[0] === '--version' || (args[0] === 'ps' && args.includes('--no-cleanup'))) {
  const result = spawnSync(${JSON.stringify(rig.file)}, [...${JSON.stringify(rig.args)}, ...args], { stdio: 'inherit' })
  process.exitCode = result.status ?? 1
} else if (JSON.stringify(args) === ${JSON.stringify(JSON.stringify(launchArgs))}) {
  writeFileSync(${JSON.stringify(launchReceipt)}, JSON.stringify(args), { flag: 'wx' })
  console.log(${JSON.stringify(resultMarker)})
} else throw new Error('Unexpected fixture command')
`, { mode: 0o700 })

  const database = async task => {
    const current = await stat(dbPath)
    assert.equal(current.dev, before.dev)
    assert.equal(current.ino, before.ino)
    const db = new Database(dbPath, { fileMustExist: true, timeout: 3000 })
    try { return db.transaction(() => task(db))() } finally { db.close() }
  }
  await database(db => {
    db.prepare('INSERT INTO rigs (id, name) VALUES (?, ?)').run(rigId, 'Synthetic Live Pi')
    db.prepare('INSERT INTO pods (id, rig_id, label, namespace) VALUES (?, ?, ?, ?)').run(podId, rigId, 'Synthetic pod', 'dev')
    db.prepare('INSERT INTO nodes (id, rig_id, pod_id, logical_id, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)').run(nodeId, rigId, podId, logicalId, 'pi', workspace.path)
    db.prepare('INSERT INTO bindings (id, node_id, tmux_session) VALUES (?, ?, ?)').run('pi-fixture-binding', nodeId, session)
    db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, startup_status, resume_type, resume_token)
      VALUES (?, ?, ?, 'exited', 'ready', 'pi_session_file', ?)`).run(occupant, nodeId, session, exact)
  })

  const verifyToken = file => database(db => {
    const observed = db.prepare(`SELECT s.id, s.node_id, s.session_name, s.resume_type, s.resume_token, b.tmux_session
      FROM sessions s JOIN bindings b ON b.node_id = s.node_id WHERE s.node_id = ? ORDER BY s.rowid DESC LIMIT 1`).get(nodeId)
    assert.deepEqual(observed, { id: occupant, node_id: nodeId, session_name: session, resume_type: 'pi_session_file', resume_token: file, tmux_session: session })
  })
  return {
    rigId, podId, logicalId, session, marker, resultMarker, launchReceipt, launchArgs, rigPath,
    append: text => appendFile(exact, entry(text)),
    verifyInitial: () => verifyToken(exact),
    async verifyReplacement() {
      assert.ok(replacementRunner)
      await verifyToken(replacement)
      assert.equal(await readFile(replacement, 'utf8'), replacementContent)
      assert.deepEqual(JSON.parse(await readFile(path.join(state, 'runner-state.json'), 'utf8')), replacementRunner)
      const identity = await readPiIdentity(packageFile, home, { rigId, logicalId, podId, session }, config.daemonPort)
      assert.equal(identity.file, replacement)
      assert.equal(identity.sessionId, 'replacement')
      assert.equal(identity.launchId, replacementRunner.launchId)
      assert.equal(identity.databaseDev, String(before.dev))
      assert.equal(identity.databaseIno, String(before.ino))
    },
    async replaceRunner() {
      await writeFile(replacement, replacementContent)
      replacementRunner = await setRunner(replacement, 'replacement')
    },
    async recordReplacement() {
      await database(db => assert.equal(db.prepare('UPDATE sessions SET resume_token = ? WHERE id = ? AND resume_token = ?').run(replacement, occupant, exact).changes, 1))
      await verifyToken(replacement)
    }
  }
}

export async function checkPiLiveReconnect({ root, config, rig, rigVersion, workspace, orca, request, until, check, testDesktop }) {
  const fixture = await seedPiFixture(root, config, rig, workspace)
  const state = await request('config.save', { ...config, rigPath: fixture.rigPath })
  assert.equal(state.snapshot.sqlite.status, 'ready')
  assert.equal(state.snapshot.rigVersion.split(/\s/, 1)[0], rigVersion, 'The worker must use the selected OpenRig version')
  const inventory = await request('pods.list', { source: 'configured' })
  const pod = inventory.pods.find(pod => pod.podId === fixture.podId)
  const seat = inventory.seats.find(seat => seat.rigId === fixture.rigId && seat.logicalId === fixture.logicalId)
  assert.ok(pod && seat && inventory.connection.matchesConfigured, 'The real OpenRig roster must expose the seeded Pi seat')
  assert.equal(seat.session, fixture.session)
  assert.equal(seat.status, 'exited')
  await fixture.verifyInitial()
  const expectedScope = { source: 'configured', instanceKey: inventory.connection.key, podKey: pod.key, seatKey: seat.key, session: seat.session }

  await orca(['plugin', 'open', plugin, '--panel', 'openrig'])
  const desktop = await until(() => testDesktop.connectPanel())
  const host = (code, signal) => desktop.evaluate(`(async () => { const guest = document.querySelector(${JSON.stringify(guestSelector)}); ${code} })()`, signal)
  const panel = (code, signal) => host(`return guest?.executeJavaScript(${JSON.stringify(`(() => { ${code} })()`)})`, signal)
  const snapshot = signal => panel(`return (${readLivePiPanel})(document)`, signal)
  const click = async (selector, signal) => assert.equal(await panel(`const button = document.querySelector(${JSON.stringify(selector)});
    if (!button || button.disabled || button.hidden) return false; button.click(); return true`, signal), true, `Cannot click ${selector}`)
  const select = async (selector, value) => assert.equal(await panel(`const select = document.querySelector(${JSON.stringify(selector)});
    if (!select || select.disabled || ![...select.options].some(o => o.value === ${JSON.stringify(value)})) return false;
    select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); return true`), true, `Cannot select ${selector}`)
  const enabled = selector => until(async () => assert.equal(await panel(`const control = document.querySelector(${JSON.stringify(selector)}); return Boolean(control && !control.disabled && !control.hidden)`), true, `Waiting for ${selector}`))
  const probe = (action = 'snapshot', { deadline, signal } = {}) => request(probeName, { action, deadline }, { signal })
  const calls = async signal => (await probe('snapshot', { signal })).calls
  const expectStopped = async (ids, signal) => {
    const { calls, stopReplies } = await probe('snapshot', { signal })
    assert.deepEqual(calls.filter(call => call.name === 'pi-live.stop').map(call => call.input.id), ids,
      'Expected pi-live.stop for each Live Pi lease')
    assert.deepEqual(stopReplies, ids.map(id => ({ id, stopped: true })),
      'The worker must acknowledge releasing each original Live Pi lease')
  }
  const expectRows = rows => until(async () => assert.deepEqual((await snapshot()).rows, rows))
  const liveButton = '#live-seats [data-live-seat]', reviewButton = '#seat-start-list [data-operation="launch-seat"]'
  try {
    await enabled('#pod-instance-source')
    await probe('begin')
    await select('#pod-instance-source', 'configured')
    await enabled('#view-dashboard'); await click('#view-dashboard')
    await enabled('#dashboard-pod'); await select('#dashboard-pod', pod.key)
    await enabled('#plugin-workspace'); await select('#plugin-workspace', workspace.id)
    await enabled(liveButton); await click(liveButton)
    await expectRows([fixture.marker.exact])
    const [first] = (await calls()).filter(call => call.name === 'pi-live.start')
    const { id: follow, ...scope } = first.input
    assert.match(follow, /^[a-f0-9]{32}$/)
    assert.deepEqual(scope, expectedScope)

    await enabled(reviewButton); await click(reviewButton)
    // The checkbox itself can exist before setup.prepare returns, inside a hidden form.
    await until(async () => assert.equal(await panel(`const consent = document.getElementById('startup-risk');
      return !consent.closest('[hidden]') && !consent.disabled && !consent.checked &&
        document.getElementById('confirm-operation').disabled`), true, 'Waiting for seat review and startup-risk consent'))
    await fixture.append(fixture.marker.review)
    await expectRows([fixture.marker.exact, fixture.marker.review])
    assert.equal((await snapshot()).open, true, 'The review hid the existing Live Pi view')
    const reviewCalls = await calls()
    assert.equal(reviewCalls.filter(call => call.name === 'pi-live.start').length, 1)
    assert.equal(reviewCalls.some(call => call.name === 'pi-live.stop' || call.name === 'setup.execute'), false)
    assert.equal(reviewCalls.filter(call => call.name === 'pi-live.read').every(call => call.input.id === follow), true)
    const review = reviewCalls.find(call => call.name === 'setup.prepare').input
    assert.deepEqual(review, { action: 'launch-seat', workspaceId: workspace.id, spec: '', podKey: pod.key, instanceKey: scope.instanceKey, seatKey: seat.key })
    check('pi-live-review-keeps-follow', 'The real browser displayed an append during same-seat review with the original follow ID and no stop or execution')

    // Share one deadline with the parked worker, including dispatch, hide and stop verification.
    await click('#startup-risk')
    await runReconnectGate(async ({ deadline, signal, remaining, untilGate, step }) => {
      await step('arming reconnect setup gate', () => probe('arm', { deadline, signal }))
      remaining()
      await step('confirming seat launch', () => click('#confirm-operation', signal))
      await step('waiting for setup.execute dispatch', () => untilGate(async () =>
        assert.equal((await calls(signal)).filter(call => call.name === 'setup.execute').length, 1, 'Expected one setup.execute call')))
      await step('hiding the OpenRig panel guest', () => host('guest.style.display = "none"; return true', signal))
      await step('waiting for hidden Live Pi pause and follow release', () => untilGate(async () => {
        assert.equal(await host('return guest.style.display', signal), 'none', 'Expected the OpenRig panel guest to stay hidden')
        const live = await snapshot(signal)
        assert.equal(live.paused, true, 'Expected Live Pi to pause while hidden')
        assert.deepEqual(live.rows, [], 'Expected Live Pi rows to clear while hidden')
        await expectStopped([follow], signal)
      }))
      await step('releasing reconnect setup gate', async () => {
        remaining()
        assert.deepEqual(await probe('release', { signal }), { released: true }, 'The worker must accept release before waiting for a result receipt')
      })
    })
    const terminalId = await until(async () => {
      const receipt = await panel(`return document.getElementById('plugin-receipt').hidden ? '' : document.getElementById('receipt-summary').textContent`)
      assert.match(receipt, /Visibility: shown/)
      const handle = receipt.match(/\bterm_[\w-]+\b/)?.[0]
      assert.ok(handle, 'Missing result terminal handle')
      const screen = (await orca(['terminal', 'read', '--terminal', handle, '--screen'])).result
      assert.ok(JSON.stringify(screen).includes(fixture.resultMarker), 'The real PTY did not display the fixture launch result')
      assert.deepEqual(JSON.parse(await readFile(fixture.launchReceipt, 'utf8')), fixture.launchArgs)
      return handle
    })
    const executions = (await calls()).filter(call => call.name === 'setup.execute')
    assert.equal(executions.length, 1)
    assert.deepEqual(executions[0].input, { planId: executions[0].input.planId, workspaceId: workspace.id, acceptStartupRisk: true })
    assert.ok(executions[0].input.planId)
    check('pi-live-hidden-result', 'The real worker opened and revealed one result terminal. Hiding cleared the rows and the worker acknowledged release of the original follow before resume')

    const pausedCalls = await calls()
    await fixture.append(fixture.marker.hidden)
    await delay(2200)
    assert.deepEqual(await calls(), pausedCalls, 'Live Pi issued a request while hidden')
    await host('guest.style.removeProperty("display"); return true')
    await enabled(liveButton)
    await delay(2200)
    assert.deepEqual(await calls(), pausedCalls, 'Returning to the Dashboard automatically followed history')
    const paused = await snapshot()
    assert.equal(paused.paused && paused.resumeEnabled, true)
    assert.deepEqual(paused.rows, [])
    await click('#pi-live-resume')
    await expectRows([fixture.marker.exact, fixture.marker.review, fixture.marker.hidden])
    const starts = (await calls()).filter(call => call.name === 'pi-live.start')
    assert.equal(starts.length, 2)
    const { id: resumed, ...resumedScope } = starts[1].input
    assert.match(resumed, /^[a-f0-9]{32}$/)
    assert.notEqual(resumed, follow)
    assert.deepEqual(resumedScope, expectedScope)
    const resumedAt = (await calls()).length
    check('pi-live-explicit-resume', 'The visible Dashboard stayed paused until Verify and resume created one new follow for the same scope')

    await fixture.verifyInitial()
    await fixture.replaceRunner()
    await until(async () => {
      const live = await snapshot()
      assert.match(live.status, /^Waiting for verified Pi history/)
      assert.deepEqual(live.rows, [])
    })
    await fixture.recordReplacement()
    await expectRows([fixture.marker.replacement])
    const identityCalls = await calls()
    assert.equal(identityCalls.filter(call => call.name === 'pi-live.start').length, 2)
    const identityReads = identityCalls.slice(resumedAt).filter(call => call.name === 'pi-live.read')
    assert.ok(identityReads.length >= 2)
    assert.equal(identityReads.every(call => call.input.id === resumed), true)
    check('pi-live-sqlite-identity', 'The worker ignored a newer sibling, waited on a runner/SQLite mismatch, then read only the newly committed file for the same SQLite node and session')
    await click('#pi-live-close')
    await until(() => expectStopped([follow, resumed]))
    await orca(['terminal', 'close', '--terminal', terminalId])
    return { verifyReplacement: fixture.verifyReplacement }
  } finally {
    await desktop.close()
  }
}
