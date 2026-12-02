import { constants } from 'node:fs'
import { open, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { fail, findExecutable, run } from './runtime.mjs'
import { readNativeJson } from './native-read.mjs'

const pid = n => Number.isSafeInteger(n) && n > 1
const sessionId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{5,79}$/.test(value) && value !== 'last'
const unavailable = () => fail('fx_live_unavailable', 'Could not verify one live fx session for the selected seat.')
const asJson = text => { try { return JSON.parse(text) } catch { throw unavailable() } }
const bounded = (text, n) => typeof text === 'string' && text.length > n ? text.slice(0, n).replace(/[\uD800-\uDBFF]$/, '') + '\n… excerpt' : typeof text === 'string' ? text : ''
const plain = text => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
const absolute = value => typeof value === 'string' && value.length < 1024 && path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value)
const fileKey = info => [info.dev, info.ino, info.ctimeMs]
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
/** @returns {'working' | 'idle' | 'unknown'} */
const activity = value => value === 'working' || value === 'idle' ? value : 'unknown'

export function fxProcesses(text) {
  const rows = new Map()
  for (const line of text.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\w/.-]+)\s+(\w{3} \w{3}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*$/.exec(line)
    if (!match || rows.has(Number(match[1]))) throw unavailable()
    rows.set(Number(match[1]), { pid: Number(match[1]), parent: Number(match[2]), uid: Number(match[3]), tty: match[4], started: match[5] })
  }
  return rows
}

export function findFxSession(payload, processes, pane, uid) {
  if (payload?.kind !== 'live_sessions' || !Array.isArray(payload.sessions) || payload.sessions.length > 512) throw unavailable()
  const belongs = proc => {
    for (let depth = 0; depth < 8 && proc?.uid === uid && proc.tty === pane.ttyName; depth++) {
      if (proc.pid === pane.pid) return true
      proc = processes.get(proc.parent)
    }
    return false
  }
  const matches = payload.sessions.filter(row => pid(row?.pid) && belongs(processes.get(row.pid)))
  if (matches.length !== 1 || !sessionId(matches[0].id) || payload.sessions.filter(row => row?.id === matches[0].id).length !== 1) throw unavailable()
  return matches[0]
}

export function projectFxHistory(payload, id, through = null) {
  const { first_turn: first, history_len: total, history } = payload || {}
  if (payload?.kind !== 'session_detail' || payload.id !== id || !Array.isArray(history) || history.length > 3 ||
      !Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(first) || first < 1 || first + history.length - 1 !== total ||
      (through !== null && total < through)) throw unavailable()
  /** @type {import('./protocol').PiLiveEvent[]} */
  const events = []
  let skippedRecords = 0
  for (const [i, turn] of history.entries()) {
    const number = first + i, key = `fx:${number}`
    if (through !== null && number <= through) continue
    if (turn?.kind !== 'assistant' || typeof turn.assistant !== 'string' || typeof turn.user?.text !== 'string') { skippedRecords++; continue }
    const user = bounded(turn.user.text, 4000) + (turn.user.images?.length ? '\n[Image omitted]' : '')
    if (user.trim()) events.push({ key: `${key}:user`, kind: 'user', title: '', text: user.trim() })
    let count = 0, hidden = false
    for (const step of Array.isArray(turn.execution?.tool_steps) ? turn.execution.tool_steps : []) {
      for (const call of Array.isArray(step?.tool_calls) ? step.tool_calls : []) {
        if (typeof call?.name !== 'string' || typeof call.id !== 'string' || !call.name || !call.id) continue
        if (++count > 2) { hidden = true; break }
        const toolId = `${key}:${count}`, title = bounded(call.name, 100)
        // Don't expose arbitrary arguments, provider payloads, handles, permission metadata or full tool outputs.
        events.push({ key: `${toolId}:call`, kind: 'tool', title, text: '', toolId })
        const result = Array.isArray(step.tool_results) && step.tool_results.find(row => row?.tool_call_id === call.id)
        if (result) events.push({ key: `${toolId}:result`, kind: 'result', title, text: bounded(result.preview, 1200), toolId, error: ['error', 'failed', 'denied'].includes(result.status) })
      }
      if (hidden) break
    }
    if (hidden) events.push({ key: `${key}:more`, kind: 'marker', title: 'Additional tool activity not shown', text: '' })
    if (turn.assistant.trim()) events.push({ key: `${key}:reply`, kind: 'assistant', title: '', text: bounded(turn.assistant, 6000) })
  }
  return { through: total, events, skippedRecords, omittedHistory: first > (through ?? 0) + 1 }
}

async function daemonRecord(home) {
  const fd = await open(path.join(home, 'daemon.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await fd.stat(), bytes = Buffer.alloc(16385)
    if (!info.isFile() || info.size > 16384) throw unavailable()
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== info.size) throw unavailable()
    return { key: fileKey(info), record: asJson(bytes.subarray(0, bytesRead).toString('utf8')) }
  } finally { await fd.close() }
}

/** Read-only adapter. The worker supplies a fresh Native seat + exact instance; the bridge never supplies command paths. */
export async function prepareFxLive(config, snapshot, connection, seat, { verifyRoute, assertCurrent }, signal,
  { execute = run, read = readNativeJson, platform = process.platform, uid = process.getuid?.(), home = homedir() } = {}) {
  if (!['darwin', 'linux'].includes(platform) || !Number.isInteger(uid) || !snapshot.tools.tmux) throw unavailable()
  const fxHome = await realpath(config.homePath || home), tmux = await realpath(snapshot.tools.tmux)
  // Fixed host paths and explicit plugin path extensions only. Never use the worker's ambient FX_* or credentials.
  const directories = [config.extraPath, path.join(fxHome, '.local/bin'), '/opt/homebrew/bin', '/opt/local/bin', '/usr/local/bin', '/usr/bin', '/bin']
    .flatMap(entry => (entry || '').split(path.delimiter)).filter(absolute)
  const env = { HOME: fxHome, PATH: directories.join(path.delimiter), LANG: 'C', LC_ALL: 'C', TZ: 'UTC' }
  const selectedFx = await findExecutable('fx', env)
  if (!selectedFx) throw unavailable()
  const fx = await realpath(selectedFx), binary = fileKey(await stat(fx))
  const command = async (file, args, active, maxBuffer, cwd = fxHome) => {
    active.throwIfAborted()
    const result = await execute(file, args, { env, cwd, signal: active, timeout: 2500, maxBuffer })
    if (!result.ok) throw unavailable()
    return result.stdout
  }
  async function bind(active) {
    await verifyRoute()
    const [daemon, health, status] = await Promise.all([
      daemonRecord(connection.home), read(connection.endpoint, '/healthz', {}, active, 65536),
      read(connection.endpoint, `/api/seat/status/${encodeURIComponent(seat.session)}`, {}, active, 65536)
    ])
    if (!pid(daemon.record?.pid) || daemon.record.port !== Number(connection.port) || health?.pid !== daemon.record.pid || health?.euid !== uid || health?.status !== 'ok' ||
        status?.rig_id !== seat.rigId || status?.logical_id !== seat.logicalId || (status?.pod_id ?? null) !== (seat.podId ?? null) || status?.seat_ref !== seat.session ||
        status?.current_occupant !== seat.session || status?.runtime !== 'fx' || status?.session_status !== 'running' || !absolute(status.launch_cwd)) throw unavailable()
    const servers = health.terminals?.servers
    // Without a per-seat authoritative socket field, multiple reachable servers are ambiguous.
    if (!Array.isArray(servers) || servers.length !== 1 || servers[0]?.state !== 'reachable' || !absolute(servers[0].socket)) throw unavailable()
    const socket = await realpath(servers[0].socket), info = await stat(socket)
    if (!info.isSocket() || info.uid !== uid) throw unavailable()
    const paneText = await command(tmux, ['-S', socket, 'list-panes', '-s', '-t', `=${seat.session}`, '-F', '#{session_name}|#{session_id}|#{pane_id}|#{pane_pid}|#{pane_tty}|#{pane_dead}|#{pid}'], active, 8192)
    const [name, tmuxSession, paneId, panePid, tty, dead, serverPid] = paneText.trim().split('|')
    if (paneText.trim().includes('\n') || name !== seat.session || !/^\$\d+$/.test(tmuxSession) || !/^%\d+$/.test(paneId) || !pid(Number(panePid)) ||
        !/^\/dev\/(?:ttys\d+|pts\/\d+)$/.test(tty) || dead !== '0' || !pid(Number(serverPid))) throw unavailable()
    const ttyName = tty.slice('/dev/'.length)
    const cwd = await realpath(status.launch_cwd)
    const [processTable, listing] = await Promise.all([
      command('/bin/ps', ['-t', ttyName, '-o', 'pid=,ppid=,uid=,tty=,lstart='], active, 32768),
      command(fx, ['sessions', '--live', '--all', '--json'], active, 524288, cwd)
    ])
    const processes = fxProcesses(processTable), pane = processes.get(Number(panePid))
    if (!pane || pane.uid !== uid || pane.tty !== ttyName) throw unavailable()
    const row = findFxSession(asJson(listing), processes, { pid: pane.pid, ttyName }, uid)
    const actual = platform === 'linux' ? await readlink(`/proc/${row.pid}/exe`) :
      (await command('/usr/sbin/lsof', ['-n', '-a', '-p', String(row.pid), '-d', 'txt', '-Fn'], active, 32768)).split('\n').find(line => line.startsWith('n'))?.slice(1)
    if (!absolute(actual) || await realpath(actual) !== fx || !equal(fileKey(await stat(fx)), binary)) throw unavailable()
    const identity = [daemon.key, daemon.record.pid, daemon.record.startedAt, status.run_id, status.handover_at, cwd, socket, fileKey(info), serverPid, tmuxSession, paneId, pane, processes.get(row.pid), row.id]
    return { identity, socket, paneId, cwd, row }
  }
  const initial = await bind(AbortSignal.any([signal, AbortSignal.timeout(10000)]))
  let through = null
  return { async readFx(signal, preview) {
    const active = AbortSignal.any([signal, AbortSignal.timeout(10000)])
    const before = await bind(active)
    if (!equal(initial.identity, before.identity)) throw unavailable()
    const detail = await command(fx, ['session', '--id', before.row.id, '--tail', '3', '--json'], active, 1048576, before.cwd)
    const { through: next, ...batch } = projectFxHistory(asJson(detail), before.row.id, through)
    let terminal
    if (preview) {
      // Capture just the pinned pane ID on the explicit daemon socket. No attach, resize, input, ANSI or alternate screen flags.
      try {
        const screen = await command(tmux, ['-S', before.socket, 'capture-pane', '-p', '-t', before.paneId, '-S', '-40'], active, 65536)
        const lines = plain(screen).trimEnd().split('\n'), window = lines.slice(-40).join('\n')
        terminal = { text: window.slice(-8000).replace(/^[\uDC00-\uDFFF]/, ''), truncated: lines.length > 40 || window.length > 8000 }
      } catch { active.throwIfAborted(); terminal = null }
    }
    const after = await bind(active)
    if (!equal(initial.identity, after.identity)) throw unavailable()
    await verifyRoute()
    active.throwIfAborted()
    assertCurrent()
    through = next
    return { ...batch, more: false, activity: activity(after.row.state), ...(preview ? { terminal } : {}) }
  } }
}
