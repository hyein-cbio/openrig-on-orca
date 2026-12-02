import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { environment, fail, run } from './runtime.mjs'
import { canFollowPiSeat } from './seat-tasks.mjs'

export const samePiSeat = (a, b) => ['nodeId', 'rigId', 'logicalId', 'podId', 'session', 'databaseDev', 'databaseIno'].every(key => a[key] === b[key])
export const samePiIdentity = (a, b) => samePiSeat(a, b) && ['occupantId', 'file', 'sessionsDir', 'sidecar', 'sessionId', 'launchId', 'dev', 'ino'].every(key => a[key] === b[key])

async function rigPackage(rig) {
  for (let dir = path.dirname(await realpath(rig)); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    try { const file = path.join(dir, 'package.json'); if (JSON.parse(await readFile(file, 'utf8')).name === '@openrig/cli') return file }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  throw fail('pi_metadata_unavailable', 'Select the npm-installed OpenRig CLI to read exact Native Pi metadata.')
}
export async function readNativePiIdentity(plan, options={}) {
  if (options.identity) return options.identity(plan)
  const execute = options.execute || run
  const selectedEnv = environment(plan.config, options.base), env = { PATH: selectedEnv.PATH, HOME: selectedEnv.HOME, LANG: selectedEnv.LANG || 'en_US.UTF-8' }
  const result = await execute(plan.node, [await realpath(fileURLToPath(new URL('./pi-session-native.mjs', import.meta.url))), plan.packageFile, plan.home, JSON.stringify(plan.target), String(plan.config.daemonPort), ...(options.live === true ? ['live'] : [])], { env, timeout: 12000, maxBuffer: 65536, signal: options.signal })
  if (!result.ok) {
    let detail = 'Exact Native Pi history is unavailable. No other conversation was selected.'
    try { const parsed = JSON.parse(result.stdout); if (typeof parsed.error === 'string' && parsed.error.length < 400) detail = parsed.error } catch { /* No raw process output crosses the panel bridge. */ }
    throw fail('pi_session_unavailable', detail)
  }
  try { return JSON.parse(result.stdout) } catch { throw fail('pi_session_unavailable', 'Native Pi metadata was unreadable. No session fallback was used.') }
}

export async function preparePiSource(config, snapshot, connection, seat) {
  if (!canFollowPiSeat(seat) || !snapshot.tools.node || !snapshot.tools.rig) throw fail('pi_seat_required', 'Choose one canonical Pi seat from Native topology; personal Pi sessions and other runtimes are not searched.')
  const node = await realpath(snapshot.tools.node)
  const effective = { ...config, instanceHome: connection.home, daemonPort: connection.port, nodePath: node }
  return { node, packageFile: await rigPackage(snapshot.tools.rig), home: connection.home, config: effective,
    source: connection.source, instanceKey: connection.key, target: { rigId: seat.rigId, logicalId: seat.logicalId, podId: seat.podId ?? null, session: seat.session }, seatKey: seat.key }
}
