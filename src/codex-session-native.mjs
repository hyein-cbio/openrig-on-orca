// Worker-only metadata helper, run on the selected OpenRig Node/SQLite ABI.
import { createRequire } from 'node:module'
import { constants, realpathSync } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inside, selectedDatabase } from './pi-session-native.mjs'

const invalid = () => new Error('Exact Native Codex history could not be verified.')
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const absolute = value => typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value)
const columns = (db, name) => new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name))

function seatIdentity(db, target, defaultHome) {
  const attachment = columns(db, 'bindings').has('attachment_type') ? 'b.attachment_type' : 'NULL'
  const rows = db.prepare(`SELECT n.id AS nodeId, n.runtime, n.pod_id AS podId, s.id AS occupantId, s.status,
    s.session_name AS session, s.resume_type AS resumeType, s.resume_token AS thread, b.tmux_session AS binding, ${attachment} AS attachment
    FROM nodes n JOIN rigs r ON r.id=n.rig_id JOIN sessions s ON s.node_id=n.id AND s.status IN ('running','idle','unknown')
    JOIN bindings b ON b.node_id=n.id WHERE n.rig_id=? AND n.logical_id=? AND r.archived_at IS NULL LIMIT 2`).all(target.rigId, target.logicalId)
  const row = rows[0]
  if (rows.length !== 1 || row.status !== 'running' || (row.attachment != null && row.attachment !== 'tmux') || row.runtime !== 'codex' ||
    row.podId !== target.podId || row.session !== target.session || row.binding !== target.session) throw invalid()
  const seat = { nodeId: String(row.nodeId), occupantId: String(row.occupantId), session: row.session }
  if (row.thread == null && (row.resumeType == null || row.resumeType === 'codex_id')) return { ...seat, pending: true }
  if (row.resumeType !== 'codex_id' || typeof row.thread !== 'string' || !uuid.test(row.thread) ||
    db.prepare("SELECT 1 FROM sessions WHERE status IN ('running','idle','unknown') AND resume_type='codex_id' AND resume_token=? AND id<>? LIMIT 1").get(row.thread, row.occupantId)) throw invalid()
  const nodeColumns = columns(db, 'nodes'), rigColumns = columns(db, 'rigs')
  const own = nodeColumns.has('account_home') ? db.prepare('SELECT account_home AS home FROM nodes WHERE id=?').get(row.nodeId)?.home : null
  const member = () => nodeColumns.has('env_json') ? db.prepare("SELECT json_extract(env_json, '$.CODEX_HOME') AS home FROM nodes WHERE id=?").get(row.nodeId)?.home : null
  const rig = () => rigColumns.has('env_json') ? db.prepare("SELECT json_extract(env_json, '$.CODEX_HOME') AS home FROM rigs WHERE id=?").get(target.rigId)?.home : null
  const codexHome = own ?? member() ?? rig() ?? defaultHome
  if (!absolute(codexHome)) throw invalid()
  return { ...seat, thread: row.thread, codexHome }
}

const fileIdentity = async file => {
  const info = await lstat(file)
  if (!info.isFile()) throw invalid()
  return { dev: String(info.dev), ino: String(info.ino) }
}
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino

async function findRollout(Database, home, thread) {
  const indexes = []
  let entries = 0
  for await (const entry of await opendir(home)) {
    if (++entries > 1024) throw invalid()
    if (!/^state_\d{1,6}\.sqlite$/.test(entry.name)) continue
    if (!entry.isFile() || indexes.length >= 12) throw invalid()
    indexes.push(path.join(home, entry.name))
  }
  const found = new Set()
  for (const file of indexes) {
    const before = await fileIdentity(file)
    const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 1000 })
    try {
      if (!sameFile(before, await fileIdentity(file))) throw invalid()
      const rows = db.prepare('SELECT rollout_path AS file FROM threads WHERE id=? LIMIT 2').all(thread)
      if (rows.length > 1 || (rows[0] && !absolute(rows[0].file))) throw invalid()
      if (rows[0]) found.add(rows[0].file)
    } finally { db.close() }
  }
  if (found.size > 1) throw invalid()
  return found.values().next().value
}

async function validateRollout(file, home, thread) {
  const sessions = path.join(home, 'sessions')
  if (!inside(sessions, file) || !/^\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T[0-9-]+-[0-9a-f-]+\.jsonl$/.test(path.relative(sessions, file)) ||
    !file.endsWith(`-${thread}.jsonl`) || await realpath(file) !== file) throw invalid()
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat(), buffer = Buffer.alloc(128 * 1024)
    if (!stat.isFile()) throw invalid()
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0), end = buffer.subarray(0, bytesRead).indexOf(10)
    if (end < 0 && bytesRead < buffer.length) return null // The first record has not been fully flushed yet.
    if (end < 0) throw invalid()
    const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end)))
    if (header?.type !== 'session_meta' || header.payload?.id !== thread) throw invalid()
    return { file, dev: String(stat.dev), ino: String(stat.ino), paginated: header.payload.history_mode === 'paginated' }
  } finally { await fd.close() }
}

export async function readCodexIdentity(packageFile, home, target, port, defaultHome) {
  const canonical = await realpath(home), bound = await selectedDatabase(canonical, port)
  const Database = createRequire(packageFile)('better-sqlite3')
  const db = new Database(bound.database, { readonly: true, fileMustExist: true, timeout: 1000 })
  try {
    const readSeat = db.transaction(() => seatIdentity(db, target, defaultHome))
    const seat = readSeat()
    let rollout = null, codexHome = null
    if (!seat.pending) {
      try {
        codexHome = await realpath(seat.codexHome)
        const file = await findRollout(Database, codexHome, seat.thread)
        if (file) rollout = await validateRollout(file, codexHome, seat.thread)
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    const current = await selectedDatabase(canonical, port)
    if (JSON.stringify(seat) !== JSON.stringify(readSeat()) || current.databaseDev !== bound.databaseDev || current.databaseIno !== bound.databaseIno) throw invalid()
    return { nodeId: seat.nodeId, occupantId: seat.occupantId, session: seat.session, databaseDev: bound.databaseDev, databaseIno: bound.databaseIno,
      thread: seat.thread ?? null, codexHome, ...(rollout || { pending: true }) }
  } finally { db.close() }
}

const isEntry = () => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}
if (isEntry()) {
  const [packageFile, home, target, port, codexHome] = process.argv.slice(2)
  try { console.log(JSON.stringify(await readCodexIdentity(packageFile, home, JSON.parse(target), port, codexHome))) }
  catch { process.exitCode = 1 }
}
