import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { cleanupRunnerDownload, junitForSteps, recordRunnerFailure } from '../ci/run-ci.mjs'
import { formatSandboxError, invokeOrcaJson } from '../scripts/ci-support.mjs'
import { devToolsPipe, runReconnectGate } from '../scripts/pi-live-reconnect.mjs'
import { configFrom, environment } from '../src/runtime.mjs'
import { persistTerminalReceipt } from '../src/terminal-receipt.mjs'
import { queryPiIdentity } from '../src/pi-session-native.mjs'

test('tilde extraPath entries are stored expanded and used by executable discovery', () => {
  const config = configFrom({ extraPath: '~/tools/bin' })
  assert.equal(config.extraPath, path.join(homedir(), 'tools/bin'))
  assert.ok(environment(config, { PATH: '/usr/bin' }).PATH.includes(config.extraPath))
  assert.equal(config.extraPath.includes('~'), false)
})
test('bootstrap, version and report-validation errors become failed JUnit cases', () => {
  for (const message of ['bootstrap failed', 'version mismatch', 'report incomplete']) {
    const summary = { suite: 'orca', steps: [{ suite: 'orca', name: 'previous', seconds: 0, ok: true }], exitCode: 1 }
    recordRunnerFailure(summary, new Error(message))
    assert.equal(summary.steps.at(-1).name, 'runner-validation')
    assert.match(junitForSteps(summary.steps), /failures="1"/)
    assert.equal(summary.exitCode, 1)
  }
  const failed = { suite: 'orca', steps: [{ suite: 'orca', name: 'failed-step', seconds: 0, ok: false }] }
  recordRunnerFailure(failed, new Error('failed step'))
  assert.equal(failed.steps.length, 1)
})
test('runner-owned downloaded apps are removed after successful and failed suites', async () => {
  for (const exitCode of [0, 1]) {
    const directory = await mkdtemp(path.join(tmpdir(), 'orca-download-cleanup-test-'))
    await writeFile(path.join(directory, 'app-fixture'), 'owned test file')
    const summary = { suite: 'orca', steps: [], exitCode }
    await cleanupRunnerDownload(directory, summary)
    await assert.rejects(readFile(path.join(directory, 'app-fixture')))
    assert.equal(summary.exitCode, exitCode)
    assert.equal(summary.bootstrapCleanup, 'complete')
  }
  let called = false
  await cleanupRunnerDownload(undefined, { suite: 'orca', steps: [] }, async () => { called = true })
  assert.equal(called, false, 'An externally supplied Orca installation must not be removed')
})
test('sandbox records only a verified owned PID before enforcing the app version pin', async () => {
  const source = await readFile(new URL('../scripts/sandbox.mjs', import.meta.url), 'utf8')
  const ownership = source.indexOf("assert.ok(appCommand.includes(path.join(root, 'orca'))")
  const recording = source.indexOf('runtimePid = candidatePid')
  const version = source.indexOf("assert.equal(report.versions.orca, '1.4.258'")
  assert.ok(ownership >= 0 && ownership < recording && recording < version)
})

test('metadata failures cannot discard an accepted terminal receipt', async () => {
  for (const storage of [
    { set: async () => { throw new Error('not exported') } },
    { set: () => { throw new Error('not exported') } }
  ]) {
    const result = await persistTerminalReceipt(storage, 'example:fixture', {}, { terminalId: 'accepted-terminal' })
    assert.equal(result.terminalId, 'accepted-terminal')
    assert.match(result.warning, /terminal was created/)
    assert.doesNotMatch(result.warning, /not exported/)
  }
  const source = await readFile(new URL('../src/terminal-receipt.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\blog\(/, 'Diagnostic logging must not be able to reject the accepted receipt')
})

test('download cleanup failures keep a nonzero exit and a failed testcase', async () => {
  const summary = { suite: 'orca', steps: [], exitCode: 0 }
  await cleanupRunnerDownload('/owned-fixture', summary, async () => { throw new Error('cannot remove') })
  assert.equal(summary.exitCode, 1)
  assert.match(junitForSteps(summary.steps), /failures="1"/)
})

test('reconnect gate timeout preserves the active step and last failed check across delay and probe aborts', async () => {
  {
    let clock = 1000
    const controller = new AbortController()
    const error = await runReconnectGate(async ({ untilGate, step }) => {
      await step('waiting for setup.execute dispatch', () => untilGate(async () => {
        assert.equal(0, 1, 'Expected one setup.execute call')
      }))
    }, {
      timeoutMs: 500,
      now: () => clock,
      createSignal: () => controller.signal,
      wait: async (ms, _value, { signal }) => {
        clock += 500
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        signal.throwIfAborted()
      }
    }).catch(err => err)
    assert.match(formatSandboxError(error), /Reconnect setup deadline expired.*while waiting for setup\.execute dispatch.*Expected one setup\.execute call/)
    assert.match(error.cause?.message || '', /Expected one setup\.execute call/)
  }

  {
    let clock = 1000, attempts = 0
    const controller = new AbortController()
    const error = await runReconnectGate(async ({ signal, untilGate, step }) => {
      await step('waiting for hidden Live Pi pause and follow release', () => untilGate(async () => {
        attempts++
        if (attempts === 1) assert.deepEqual([], ['follow-1'], 'Expected pi-live.stop for each Live Pi lease')
        clock += 500
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        signal.throwIfAborted()
      }))
    }, {
      timeoutMs: 500,
      now: () => clock,
      createSignal: () => controller.signal,
      wait: async ms => { clock += ms }
    }).catch(err => err)
    assert.match(formatSandboxError(error), /while waiting for hidden Live Pi pause and follow release.*Expected pi-live\.stop for each Live Pi lease/)
    assert.match(error.cause?.message || '', /Expected pi-live\.stop for each Live Pi lease/)
  }

  {
    let clock = 1000, attempts = 0
    const controller = new AbortController()
    const error = await runReconnectGate(async ({ untilGate, step }) => {
      await step('waiting for hidden Live Pi pause and follow release', () => untilGate(async () => {
        attempts++
        if (attempts === 1) assert.equal('block', 'none', 'Expected the OpenRig panel guest to stay hidden')
        clock += 500
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        assert.equal(false, true, 'Expected Live Pi to pause while hidden')
      }))
    }, {
      timeoutMs: 500,
      now: () => clock,
      createSignal: () => controller.signal,
      wait: async ms => { clock += ms }
    }).catch(err => err)
    const formatted = formatSandboxError(error)
    assert.match(formatted, /Expected Live Pi to pause while hidden/)
    assert.doesNotMatch(formatted, /guest to stay hidden/)
  }

  {
    let clock = 1000
    const controller = new AbortController()
    const error = await runReconnectGate(async ({ signal, untilGate, step }) => {
      await step('waiting for setup.execute dispatch', () => untilGate(async () => {
        clock += 500
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        signal.throwIfAborted()
      }))
    }, {
      timeoutMs: 500,
      now: () => clock,
      createSignal: () => controller.signal
    }).catch(err => err)
    assert.match(formatSandboxError(error), /while waiting for setup\.execute dispatch.*TimeoutError/)
  }

  {
    let clock = 1000, attempts = 0
    const controller = new AbortController()
    const error = await runReconnectGate(async ({ untilGate, step }) => {
      await step('waiting for hidden Live Pi pause and follow release', () => untilGate(async () => {
        attempts++
        if (attempts === 1) assert.equal(false, true, 'Expected Live Pi to pause while hidden')
        clock += 500
      }))
    }, {
      timeoutMs: 500,
      now: () => clock,
      createSignal: () => controller.signal,
      wait: async ms => { clock += ms }
    }).catch(err => err)
    const formatted = formatSandboxError(error)
    assert.match(formatted, /Reconnect setup deadline expired.*while waiting for hidden Live Pi pause and follow release/)
    assert.doesNotMatch(formatted, /Expected Live Pi to pause while hidden/)
  }

  {
    const error = await runReconnectGate(async ({ step }) => {
      await step('confirming seat launch', async () => { throw new Error('Cannot click #confirm-operation') })
    }, { timeoutMs: 5000 }).catch(err => err)
    assert.equal(error.message, 'Cannot click #confirm-operation')
    assert.equal(error.cause, undefined)
  }
})

test('formatSandboxError preserves error causes without duplicating embedded messages or looping on cycles', () => {
  const root = new Error('socket closed')
  const wrapped = new Error('deadline expired', { cause: root })
  assert.equal(formatSandboxError(wrapped), 'Error: deadline expired | cause: Error: socket closed')
  const embedded = new Error('deadline expired: Error: socket closed', { cause: root })
  assert.equal(formatSandboxError(embedded), 'Error: deadline expired: Error: socket closed')
  const cycleA = new Error('cycle A'), cycleB = new Error('cycle B', { cause: cycleA })
  cycleA.cause = cycleB
  assert.equal(formatSandboxError(cycleA), 'Error: cycle A | cause: Error: cycle B')
})

test('reconnect gate cancels an in-flight DevTools pipe probe at the real deadline, discards late replies, and keeps the last failed check', async () => {
  const input = new PassThrough(), output = new PassThrough()
  const cdp = devToolsPipe(input, output)
  const requests = []
  let buffer = ''
  input.setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    let delimiter
    while ((delimiter = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, delimiter))
      buffer = buffer.slice(delimiter + 1)
      requests.push(message)
      if (message.id === 1) output.write(JSON.stringify({ id: 1, result: { result: { value: { paused: false, rows: ['row'] } } } }) + '\0')
      else if (message.id === 3) output.write(JSON.stringify({ id: 3, result: { ok: true } }) + '\0')
    }
  })
  try {
    const started = Date.now()
    const error = await runReconnectGate(async ({ signal, untilGate, step }) => {
      await step('waiting for hidden Live Pi pause and follow release', () => untilGate(async () => {
        const reply = await cdp.request('Runtime.evaluate', { expression: 'snapshot()' }, { sessionId: 'sess-1', signal })
        assert.equal(reply.result.value.paused, true, 'Expected Live Pi to pause while hidden')
      }))
    }, { timeoutMs: 250, intervalMs: 20 }).catch(err => err)
    assert.ok(Date.now() - started < 2000, 'DevTools cancellation must not wait for the 5000ms transport timeout')
    assert.deepEqual(requests.map(request => request.id), [1, 2])
    assert.match(formatSandboxError(error), /Reconnect setup deadline expired.*while waiting for hidden Live Pi pause and follow release.*Expected Live Pi to pause while hidden/)
    output.write(JSON.stringify({ id: 2, result: { late: true } }) + '\0')
    assert.deepEqual(await cdp.request('Target.getTargets'), { ok: true })
  } finally {
    cdp.close()
  }
})

test('reconnect gate cancels a live Orca CLI subprocess probe at the real deadline, ignores buffered stdout on abort, and keeps the last failed check', async () => {
  const children = [], aborted = []
  const invoke = (file, args, options) => new Promise((resolve, reject) => {
    assert.equal(args.at(-1), '--json')
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        const failure = Object.assign(error, { stdout, stderr })
        if (options?.signal?.aborted) aborted.push(failure)
        reject(failure)
      } else resolve({ stdout, stderr })
    })
    children.push(child)
  })
  let attempts = 0
  try {
    const started = Date.now()
    const error = await runReconnectGate(async ({ signal, untilGate, step }) => {
      await step('waiting for setup.execute dispatch', () => untilGate(async () => {
        attempts++
        const script = attempts === 1
          ? 'console.log(JSON.stringify({ ok: true, result: { calls: [] } }))'
          : 'console.log(JSON.stringify({ ok: true, result: { calls: [{ name: "setup.execute" }] } })); setTimeout(() => {}, 15000)'
        const reply = await invokeOrcaJson(invoke, process.execPath, ['-e', script, '--'], false, { signal })
        assert.equal(reply.result.calls.filter(call => call.name === 'setup.execute').length, 1, 'Expected one setup.execute call')
      }))
    }, { timeoutMs: 1200, intervalMs: 25 }).catch(err => err)
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 1000 && elapsed < 4500, `Expected cancellation at the configured 1200ms gate deadline, got ${elapsed}ms`)
    assert.equal(children.length, 2)
    assert.equal(aborted.length, 1)
    assert.equal(aborted[0].code, 'ABORT_ERR')
    assert.equal(aborted[0].cause?.name, 'TimeoutError')
    assert.deepEqual(JSON.parse(aborted[0].stdout), { ok: true, result: { calls: [{ name: 'setup.execute' }] } })
    if (children[1].exitCode === null && children[1].signalCode === null) await once(children[1], 'exit', { signal: AbortSignal.timeout(3000) })
    assert.ok(children[1].exitCode !== null || children[1].signalCode !== null)
    assert.match(formatSandboxError(error), /Reconnect setup deadline expired.*while waiting for setup\.execute dispatch.*Expected one setup\.execute call/)
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
})

test('queryPiIdentity selects the latest occupant by rowid rather than lexicographic MAX(id)', () => {
  let sqlObserved = ''
  const db = {
    prepare(sql) {
      if (sql.includes('FROM nodes')) sqlObserved = sql
      return {
        all() {
          return [{ nodeId: 'node-1', rigId: 'rig-1', logicalId: 'dev.lead', podId: 'pod-1', runtime: 'pi', occupantId: '0000-new-uuid', session: 'lead@rig', resumeType: 'pi_session_file', file: '/tmp/home/state/pi/lead@rig/sessions/new.jsonl', binding: 'lead@rig' }]
        },
        get() { return null }
      }
    }
  }
  const identity = queryPiIdentity(db, '/tmp/home', { rigId: 'rig-1', logicalId: 'dev.lead', podId: 'pod-1', session: 'lead@rig' })
  assert.match(sqlObserved, /s\.rowid=\(SELECT MAX\(s2\.rowid\) FROM sessions s2 WHERE s2\.node_id=n\.id\)/)
  assert.doesNotMatch(sqlObserved, /MAX\(s2\.id\)/)
  assert.equal(identity.occupantId, '0000-new-uuid')
})
