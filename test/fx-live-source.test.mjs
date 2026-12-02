import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { findFxSession, fxProcesses, prepareFxLive, projectFxHistory } from '../src/fx-live-source.mjs'

const id = 'Abc123Def456', otherId = 'Other1234', tty = 'ttys006', uid = process.getuid()
const time = 'Wed Dec  2 15:29:35 2026'
const seat = { rigId: 'rig-id', logicalId: 'dev.fx', podId: 'pod-id', session: 'dev-fx@rig', runtime: 'fx' }
const table = (...rows) => rows.map(([pid, parent, terminal, start = time]) => `${pid} ${parent} ${uid} ${terminal} ${start}`).join('\n')
const listing = (...sessions) => ({ kind: 'live_sessions', sessions })
const history = (turns, total = turns.length, session = id) => ({ kind: 'session_detail', id: session, history: turns, history_len: total, first_turn: total - turns.length + 1 })
const turn = assistant => ({ kind: 'assistant', user: { text: 'prompt', images: ['never projected image data'] }, assistant,
  execution: { tool_steps: [{ tool_calls: [{ name: 'shell', id: 'one', arguments_json: 'private args' }], tool_results: [{ tool_call_id: 'one', status: 'error', preview: 'short output', output: 'private full output', output_handle: 'private file' }] }] } })

test('fx discovery requires one matching session by same-user TTY and pane ancestry; cwd alone is never binding', () => {
  const processes = fxProcesses(table([10, 3, tty], [11, 10, tty], [12, 11, tty], [13, 3, tty], [14, 10, 'ttys009'])), pane = { pid: 10, ttyName: tty }
  const primary = { id, pid: 12, workspace_root: '/same' }, foreign = { id: otherId, pid: 13, workspace_root: '/same' }
  assert.equal(findFxSession(listing(foreign, primary), processes, pane, uid), primary)
  for (const data of [listing(foreign), listing(primary, { id: otherId, pid: 12 }), listing(primary, { id, pid: 13 }), listing({ id: 'last', pid: 12 }), listing({ id, pid: 14 }), { sessions: [primary] }]) {
    assert.throws(() => findFxSession(data, processes, pane, uid), /verify one live fx session/)
  }
  assert.throws(() => findFxSession(listing(primary), processes, pane, uid + 1), /verify one live fx session/)
})

test('fx history projects only completed turns and bounded tool previews; deduplicates and reports a missed window', () => {
  const result = projectFxHistory(history([turn('answer-4'), turn('answer-5')], 5), id, 1)
  assert.equal(result.through, 5); assert.equal(result.omittedHistory, true)
  assert.deepEqual(result.events.map(row => row.kind), ['user', 'tool', 'result', 'assistant', 'user', 'tool', 'result', 'assistant'])
  assert.match(result.events[0].text, /Image omitted/)
  assert.equal(result.events[2].error, true); assert.equal(result.events[2].text, 'short output')
  assert.doesNotMatch(JSON.stringify(result), /private|never projected/)
  assert.equal(projectFxHistory(history([turn('answer-5')], 5), id, 5).events.length, 0)
  assert.equal(projectFxHistory(history([]), id).through, 0)
  assert.throws(() => projectFxHistory(history([], 0, otherId), id), /verify/)
  assert.throws(() => projectFxHistory(history([turn('replaced')]), id, 5), /verify/)
  assert.throws(() => projectFxHistory(history(Array(4).fill(turn('excess'))), id), /verify/)
})

async function fixture(t) {
  const dir = await mkdtemp('/tmp/orca-fx-'), bin = path.join(dir, 'bin'), sock = path.join(dir, 'tmux.sock')
  await mkdir(bin)
  const fx = path.join(await import('node:fs/promises').then(fs => fs.realpath(bin)), 'fx')
  const tmux = path.join(path.dirname(fx), 'tmux')
  await Promise.all([writeFile(fx, '', { mode: 0o700 }), writeFile(tmux, '', { mode: 0o700 }), writeFile(path.join(dir, 'daemon.json'), JSON.stringify({ pid: 100, port: 7433, startedAt: time }))])
  const server = createServer().listen(sock)
  t.after(async () => { if (server.listening) await new Promise(resolve => server.close(resolve)); await rm(dir, { force: true, recursive: true }) })
  await once(server, 'listening')
  const state = { capture: false, switchDuringRead: false, replaced: false, captureError: false, commands: [], captureCalls: 0 }
  const read = async (_endpoint, route) => route === '/healthz' ? { status: 'ok', euid: uid, pid: 100, terminals: { servers: [{ socket: sock, state: 'reachable' }] } } :
    { rig_id: seat.rigId, pod_id: seat.podId, logical_id: seat.logicalId, seat_ref: seat.session, current_occupant: seat.session, runtime: 'fx', session_status: 'running', launch_cwd: dir }
  const execute = async (file, args, options) => {
    assert.deepEqual(Object.keys(options.env).sort(), ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TZ'])
    assert.equal(options.timeout, 2500); assert.ok(options.maxBuffer <= 1048576)
    state.commands.push(args)
    let result
    if (file === fx && args.join(' ') === 'sessions --live --all --json') result = listing({ pid: 12, id: state.replaced ? otherId : id, state: 'idle' })
    else if (file === fx) {
      assert.deepEqual(args, ['session', '--id', id, '--tail', '3', '--json'])
      result = history([turn('answer')]); state.replaced ||= state.switchDuringRead
    } else if (file === '/bin/ps') result = table([10, 3, tty], [12, 10, tty])
    else if (file === '/usr/sbin/lsof') result = `p12\nftxt\nn${fx}\n`
    else {
      assert.equal(file, tmux); assert.equal(await import('node:fs/promises').then(fs => fs.realpath(sock)), args[1])
      if (args[2] === 'list-panes') {
        assert.equal(args[5], `=${seat.session}`); result = `${seat.session}|$4|%5|10|/dev/${tty}|0|20\n`
      } else {
        assert.deepEqual(args.slice(2), ['capture-pane', '-p', '-t', '%5', '-S', '-40']); state.captureCalls++
        if (state.captureError) return { ok: false, stdout: 'not returned' }
        result = `${'older\n'.repeat(41)}\x1b[31m<inert>\x1b[0m\x07\n`
      }
    }
    return { ok: true, stdout: typeof result === 'string' ? result : JSON.stringify(result) }
  }
  const signal = AbortSignal.timeout(15000)
  const source = await prepareFxLive({ homePath: dir, extraPath: bin }, { tools: { tmux } }, { home: dir, endpoint: 'http://127.0.0.1:7433', port: '7433' }, seat,
    { verifyRoute: async () => {}, assertCurrent: () => {} }, signal, { execute, read, platform: 'darwin', uid })
  return { source, signal, state }
}

test('fx adapter uses exact read-only commands and only captures on opt-in', async t => {
  const { source, signal, state } = await fixture(t)
  const initial = await source.readFx(signal, false)
  assert.equal(initial.activity, 'idle'); assert.equal(initial.events.at(-1).text, 'answer'); assert.equal('terminal' in initial, false); assert.equal(state.captureCalls, 0)
  const preview = await source.readFx(signal, true)
  assert.equal(preview.events.length, 0); assert.equal(preview.terminal.truncated, true)
  assert.equal(preview.terminal.text.split('\n').length, 40); assert.match(preview.terminal.text, /<inert>$/)
  assert.doesNotMatch(preview.terminal.text, /[\x1b\x07]/); assert.equal(state.captureCalls, 1)
  state.captureError = true
  assert.equal((await source.readFx(signal, true)).terminal, null)
})

test('fx adapter discards a read on a mid-read session switch, including captured output', async t => {
  const { source, signal, state } = await fixture(t)
  state.switchDuringRead = true
  await assert.rejects(source.readFx(signal, true), /verify one live fx session/)
  assert.equal(state.captureCalls, 1)
  await assert.rejects(source.readFx(signal, false), /verify one live fx session/)
})
