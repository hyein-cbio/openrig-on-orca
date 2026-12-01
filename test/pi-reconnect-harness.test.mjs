import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { readLivePiPanel } from '../scripts/pi-live-browser-state.mjs'
import { devToolsPipe, instrumentReconnectWorker } from '../scripts/pi-live-reconnect.mjs'

test('readLivePiPanel reflects open, paused, resume-enabled and rendered user bubble state', () => {
  const makeDoc = ({ panelHidden, resumeHidden, resumeDisabled, statusText, rows }) => {
    const map = {
      'pi-live': { hidden: panelHidden },
      'pi-live-resume': { hidden: resumeHidden, disabled: resumeDisabled },
      'pi-live-status': { textContent: statusText },
      'pi-live-log': { querySelectorAll: selector => selector === '.pi-esp-user-bubble' ? rows.map(textContent => ({ textContent })) : [] }
    }
    return { getElementById: id => map[id] }
  }

  assert.deepEqual(
    readLivePiPanel(makeDoc({ panelHidden: true, resumeHidden: true, resumeDisabled: true, statusText: '', rows: [] })),
    { open: false, paused: false, resumeEnabled: false, status: '', rows: [] }
  )

  assert.deepEqual(
    readLivePiPanel(makeDoc({ panelHidden: false, resumeHidden: false, resumeDisabled: false, statusText: 'Paused while hidden. Verify and resume.', rows: [] })),
    { open: true, paused: true, resumeEnabled: true, status: 'Paused while hidden. Verify and resume.', rows: [] }
  )

  assert.deepEqual(
    readLivePiPanel(makeDoc({ panelHidden: false, resumeHidden: false, resumeDisabled: true, statusText: 'Paused while hidden', rows: [] })),
    { open: true, paused: true, resumeEnabled: false, status: 'Paused while hidden', rows: [] }
  )

  assert.deepEqual(
    readLivePiPanel(makeDoc({ panelHidden: false, resumeHidden: true, resumeDisabled: false, statusText: 'Following', rows: ['first', 'second'] })),
    { open: true, paused: false, resumeEnabled: false, status: 'Following', rows: ['first', 'second'] }
  )
})

test('devToolsPipe handles split/coalesced frames, RPC errors, pre-aborted signals, malformed JSON, overflow and close', async () => {
  // Split & coalesced frames + RPC error keeps pipe alive.
  {
    const input = new PassThrough(), output = new PassThrough()
    const cdp = devToolsPipe(input, output)
    try {
      const p1 = cdp.request('Method.one')
      const p2 = cdp.request('Method.two')
      const p3 = cdp.request('Method.three')
      const first = JSON.stringify({ id: 1, result: { ok: 1 } }) + '\0'
      const second = JSON.stringify({ id: 2, error: { message: 'Target detached' } }) + '\0'
      const third = JSON.stringify({ id: 3, result: { ok: 3 } }) + '\0'
      output.write(first.slice(0, 10))
      output.write(first.slice(10) + second + third)
      assert.deepEqual(await p1, { ok: 1 })
      await assert.rejects(p2, /Target detached/)
      assert.deepEqual(await p3, { ok: 3 })

      const aborted = AbortSignal.abort(new Error('already cancelled'))
      await assert.rejects(cdp.request('Method.four', {}, { signal: aborted }), /already cancelled/)
    } finally { cdp.close() }
  }

  // Malformed JSON closes pipe and rejects in-flight and subsequent calls.
  {
    const input = new PassThrough(), output = new PassThrough()
    const cdp = devToolsPipe(input, output)
    const pending = cdp.request('Method.bad')
    output.write('{not valid json\0')
    await assert.rejects(pending, SyntaxError)
    await assert.rejects(cdp.request('Method.afterBad'), SyntaxError)
  }

  // Pending buffer exceeding 1 MiB closes pipe with limit error.
  {
    const input = new PassThrough(), output = new PassThrough()
    const cdp = devToolsPipe(input, output)
    const pending = cdp.request('Method.huge')
    output.write('x'.repeat(1024 * 1024 + 16))
    await assert.rejects(pending, /exceeds the test limit/)
    await assert.rejects(cdp.request('Method.afterHuge'), /exceeds the test limit/)
  }

  // Closing output stream rejects pending and later calls cleanly.
  {
    const input = new PassThrough(), output = new PassThrough()
    const cdp = devToolsPipe(input, output)
    const pending = cdp.request('Method.closed')
    output.end()
    await assert.rejects(pending, /DevTools pipe closed/)
    await assert.rejects(cdp.request('Method.afterClose'), /DevTools pipe closed/)
  }
})

test('instrumentReconnectWorker enforces probe state machine, gates setup.execute until release and caps call budget', async t => {
  const stage = await mkdtemp(path.join(tmpdir(), 'pi-reconnect-probe-'))
  t.after(() => rm(stage, { recursive: true, force: true }))
  await mkdir(path.join(stage, 'src'), { recursive: true })
  await writeFile(path.join(stage, 'src', 'worker.ts'), `export default function activate(orca) {
  orca.panels.handle('setup.execute', async input => ({ executed: input.planId }))
  orca.panels.handle('pi-live.stop', async input => ({ stopped: input.ok === true }))
  orca.panels.handle('pi-live.read', async input => ({ rows: [input.id] }))
  orca.panels.handle('unobserved.call', async input => ({ raw: input }))
}
`)
  await instrumentReconnectWorker(stage)

  // Execute the exact generated wrapper under plain Node ESM by resolving its extensionless sibling import.
  const original = await readFile(path.join(stage, 'src', 'reconnect-original-worker.ts'), 'utf8')
  const wrapped = await readFile(path.join(stage, 'src', 'worker.ts'), 'utf8')
  await writeFile(path.join(stage, 'src', 'reconnect-original-worker.mjs'), original)
  const runnable = path.join(stage, 'src', 'worker-runnable.mjs')
  await writeFile(runnable, wrapped.replace("'./reconnect-original-worker'", "'./reconnect-original-worker.mjs'"))

  const handlers = new Map()
  const { default: activate } = await import(pathToFileURL(runnable).href)
  activate({ panels: { handle: (name, fn) => { handlers.set(name, fn) } } })

  const probe = (input) => handlers.get('test.pi-live.reconnect-probe')(input)
  const ctx = () => ({ signal: new AbortController().signal })

  // Invalid state transitions fail closed.
  assert.throws(() => probe({ action: 'release' }), /not pending or has expired/)
  assert.throws(() => probe({ action: 'arm', deadline: Date.now() + 5000 }), /Invalid reconnect probe state/)

  assert.deepEqual(probe({ action: 'begin' }), { calls: [], stopReplies: [] })
  assert.throws(() => probe({ action: 'begin' }), /Invalid reconnect probe state/)
  assert.throws(() => probe({ action: 'arm', deadline: Date.now() - 10 }), /Invalid or expired/)
  assert.throws(() => probe({ action: 'arm', deadline: Date.now() + 60_000 }), /Invalid or expired/)

  // Arm gate, hold setup.execute until release, and record stop replies.
  probe({ action: 'arm', deadline: Date.now() + 5000 })
  assert.throws(() => probe({ action: 'arm', deadline: Date.now() + 5000 }), /Invalid reconnect probe state/)

  let settled = false
  const executing = handlers.get('setup.execute')({ planId: 'plan-1' }, ctx()).then(result => { settled = true; return result })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(settled, false, 'setup.execute must wait while the reconnect gate is armed')

  assert.deepEqual(await handlers.get('pi-live.stop')({ id: 'lease-1', ok: true }, ctx()), { stopped: true })
  assert.deepEqual(await handlers.get('pi-live.stop')({ id: 'lease-2', ok: false }, ctx()), { stopped: false })
  assert.deepEqual(await handlers.get('unobserved.call')('echo', ctx()), { raw: 'echo' })

  assert.deepEqual(probe({ action: 'release' }), { released: true })
  assert.throws(() => probe({ action: 'release' }), /not pending or has expired/)
  assert.deepEqual(await executing, { executed: 'plan-1' })

  const snap = probe({ action: 'snapshot' })
  assert.deepEqual(snap.calls.map(c => c.name), ['setup.execute', 'pi-live.stop', 'pi-live.stop'])
  assert.deepEqual(snap.stopReplies, [{ id: 'lease-1', stopped: true }, { id: 'lease-2', stopped: false }])

  // Enforce the 256-call observation budget.
  for (let i = snap.calls.length; i < 256; i++) await handlers.get('pi-live.read')({ id: `r-${i}` }, ctx())
  await assert.rejects(handlers.get('pi-live.read')({ id: 'overflow' }, ctx()), /exceeded its call budget/)
})

test('pi-export-guard rejects missing or async marked renderers and blocks link/download clicks only', async () => {
  const guardSource = await readFile(new URL('../src/visualizer/pi-export-guard.js', import.meta.url), 'utf8')

  const makeContext = (marked) => {
    const listeners = []
    class FakeElement {
      constructor(matches) { this._matches = matches }
      closest(selector) { return this._matches.includes(selector) ? this : null }
    }
    const context = {
      Element: FakeElement,
      document: { addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }) },
      ...(marked === undefined ? {} : { marked })
    }
    context.globalThis = context
    return { context, listeners, FakeElement }
  }

  assert.throws(() => vm.runInNewContext(guardSource, makeContext(undefined).context), /Unsupported Pi HTML renderer/)
  assert.throws(() => vm.runInNewContext(guardSource, makeContext({}).context), /Unsupported Pi HTML renderer/)

  const asyncEnv = makeContext({ parse: async () => '<p>async</p>' })
  vm.runInNewContext(guardSource, asyncEnv.context)
  assert.throws(() => asyncEnv.context.marked.parse('hi'), /Unsupported asynchronous Pi Markdown renderer/)

  const syncEnv = makeContext({ parse: text => `<p>${text}</p>` })
  vm.runInNewContext(guardSource, syncEnv.context)
  assert.equal(syncEnv.listeners.length, 1)
  assert.equal(syncEnv.listeners[0].type, 'click')
  assert.equal(syncEnv.listeners[0].capture, true)

  const dispatchClick = target => {
    let prevented = false, stopped = false
    syncEnv.listeners[0].fn({
      target,
      preventDefault: () => { prevented = true },
      stopImmediatePropagation: () => { stopped = true }
    })
    return { prevented, stopped }
  }

  assert.deepEqual(dispatchClick(new syncEnv.FakeElement(['a[href],.download-json-btn'])), { prevented: true, stopped: true })
  assert.deepEqual(dispatchClick(new syncEnv.FakeElement([])), { prevented: false, stopped: false })
  assert.deepEqual(dispatchClick({ closest: () => ({}) }), { prevented: false, stopped: false })
})
