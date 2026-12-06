import { unlink } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { buildPlan, fingerprint, PlanStore } from './plans.mjs'
import { stageAction } from './action-files.mjs'
import { stageLaunchProgram } from './launch-review.mjs'
import { createTerminalView, persistTerminalReceipt, revealTerminal } from './terminal-receipt.mjs'
import { configFrom, daemonState, discover, environment, fail, listInstructionSeats, listSeats, rigInvocation, run } from './runtime.mjs'
import { canInstruct, instructionTextError } from './seat-instructions.mjs'
import { canStartSeat, canQueueTask, liveSeatRuntime, taskTextError, sameSeatDefinition, messageRequest } from './seat-tasks.mjs'
import { stageTaskBody, taskHash, validTaskId, checkTask, queueCreateArgs, taskBodyPath } from './task-files.mjs'
import { readPodInventory, connectedPodConfig, assertPodInstance, podConnection } from './pod-inventory.mjs'
import { resolveTuiConsole, recheckTuiConsole } from './tui-console.mjs'
import { inspectDaemonTarget, resolveDaemonStart, recheckDaemonStart } from './daemon-start.mjs'
import { readUserReports } from './user-reports.mjs'
import { readSeatReport } from './seat-reports.mjs'
import { readPodRelations } from './pod-relations.mjs'
import { prepareCodexSource, preparePiSource, readNativePiIdentity, samePiSeat } from './pi-live-source.mjs'
import { prepareFxLive } from './fx-live-source.mjs'
import { PiLiveSessions } from './pi-live-session'
import { podKeyOf, seatInPod } from './pods.mjs'
import type { Config, ExampleRecord, LiveMessageResult, PiLiveScope, Seat, Workspace, Snapshot } from './protocol'

const CONFIG = 'config.v1'

export default function activate(orca: OrcaWorkerApi): void {
  const plans = new PlanStore(), livePi = new PiLiveSessions(), sending = new Set<string>()
  const getConfig = async (): Promise<Config> => configFrom((await orca.storage.get(CONFIG)) || {})
  let routingRevision = 0, configurationWrites = 0
  async function storeConfig(config: Config) {
    routingRevision++; configurationWrites++
    try { await orca.storage.set(CONFIG, config) } finally { configurationWrites--; routingRevision++ }
  }
  async function workspaces(): Promise<Workspace[]> {
    const result = await orca.host.call('workspace.list')
    if (result.truncated) throw fail('workspace_list_truncated', 'Workspace list is incomplete; narrow your Orca workspace inventory before using this plugin')
    return result.workspaces.map(w => ({ id: w.id, name: w.name, project: w.project || null, path: w.path, hostId: w.hostId || null }))
  }
  async function workspace(id: string): Promise<Workspace> {
    if (typeof id !== 'string' || !id) throw fail('workspace_required', 'Choose the destination Orca workspace')
    const found = (await workspaces()).find(w => w.id === id)
    if (!found || (found.hostId && found.hostId !== 'local')) throw fail('local_workspace_required', 'Choose an existing local Orca workspace; remote/WSL host bridging is not supported yet')
    return found
  }
  async function liveSeat(config: Config, snapshot: Snapshot, input: PiLiveScope, execute: typeof run) {
    const runtime = input.runtime ?? 'pi'
    if (!['pi', 'fx', 'codex'].includes(runtime) || !['tui', 'configured'].includes(input.source) || typeof input.instanceKey !== 'string' || !/^[a-f0-9]{64}$/.test(input.instanceKey) ||
      typeof input.podKey !== 'string' || !input.podKey || input.podKey.length > 1000 || typeof input.seatKey !== 'string' || !input.seatKey || input.seatKey.length > 1000) throw fail('live_seat_required', 'Select one supported seat from Native topology.')
    const catalog = await readPodInventory(config, snapshot, input.source, execute)
    const pod = catalog.pods.find(p => p.key === input.podKey), seat = catalog.seats.find(s => s.key === input.seatKey && seatInPod(s, pod))
    const supported = liveSeatRuntime(seat) === runtime
    if (catalog.connection.key !== input.instanceKey || !pod || !seat || !supported || seat.session !== input.session) throw fail('live_seat_changed', 'The selected Native seat, pod or instance is unavailable or changed. No session was guessed.')
    return { catalog, seat }
  }
  async function state() {
    const config = await getConfig()
    const [snapshot, spaces] = await Promise.all([discover(config), workspaces()])
    return { config, snapshot, workspaces: spaces, daemon: await daemonState(config, snapshot) }
  }
  orca.panels.handle('environment.scan', state)
  orca.panels.handle('instance.inspect', async input => inspectDaemonTarget(await getConfig(), input.source, input.tuiPort))
  orca.panels.handle('config.save', async input => {
    const config = configFrom(input)
    await storeConfig(config)
    return state()
  })
  const abortable = (signal?: AbortSignal): typeof run => (file, args, options) => {
    if (signal?.aborted) throw fail('cancelled', 'Observation cancelled before another read')
    return run(file, args, { ...options, ...(signal ? { signal } : {}) })
  }
  async function observationTools(config: Config, signal: AbortSignal) {
    const execute = abortable(signal)
    const snapshot = await discover({ ...config, provider: 'none' }, { execute })
    if (signal.aborted) throw fail('cancelled', 'Observation cancelled')
    return { snapshot, execute }
  }
  orca.panels.handle('pi-live.start', (input, { panel, signal }) => livePi.start(panel.id, input?.id, signal, async active => {
    const revision = routingRevision, config = await getConfig(), stamp = JSON.stringify(config)
    const assertRevision = () => {
      if (configurationWrites || routingRevision !== revision) throw fail('pi_live_changed', 'The selected OpenRig instance changed.')
    }
    assertRevision()
    const { snapshot, execute } = await observationTools(config, active)
    const { catalog, seat } = await liveSeat(config, snapshot, input, execute)
    const verifyRoute = async () => {
      const current = await getConfig()
      if (JSON.stringify(current) !== stamp || (await podConnection(current, catalog.connection.source)).key !== catalog.connection.key) throw fail('pi_live_changed', 'The selected OpenRig instance changed.')
      assertRevision()
    }
    if (input.runtime === 'fx') return prepareFxLive(config, snapshot, catalog.connection, seat, { verifyRoute, assertCurrent: assertRevision }, active)
    if (input.runtime === 'codex') return prepareCodexSource(config, snapshot, catalog.connection, seat, verifyRoute, assertRevision, active)
    const source = await preparePiSource(config, snapshot, catalog.connection, seat)
    assertRevision()
    const read = (signal: AbortSignal) => readNativePiIdentity(source, { signal, live: true })
    const initial = await read(active)
    return { initial: initial.pending ? null : initial, assertCurrent: assertRevision, async resolve(signal) {
      await verifyRoute()
      signal.throwIfAborted()
      const current = await read(signal)
      if (!samePiSeat(initial, current)) throw fail('pi_live_changed', 'The selected Native Pi seat changed.')
      await verifyRoute()
      signal.throwIfAborted()
      return current.pending ? null : current
    } }
  }))
  orca.panels.handle('pi-live.read', (input, { panel, signal }) => livePi.read(panel.id, input?.id, signal, input?.preview === true))
  orca.panels.handle('pi-live.stop', (input, { panel }) => livePi.stop(panel.id, input?.id))
  // An explicit Send only allows one pinned Native queue request, not an arbitrary command.
  orca.panels.handle('live-message.send', async (input, { signal }): Promise<LiveMessageResult> => {
    const reject = (detail: string): LiveMessageResult => ({ outcome: 'rejected', detail })
    const id = input?.requestId, problem = instructionTextError(input?.message)
    if (!validTaskId(id) || problem || (input.runtime !== undefined && input.runtime !== 'pi') || typeof input.session !== 'string' || !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(input.session) || input.session.length > 200)
      return reject(problem || 'Choose a running Pi seat.')
    const unknown = (): LiveMessageResult => ({ outcome: 'attempted', task: { id, destination: input.session, registration: 'unverified', state: 'unknown', detail: 'Check request status.' } })
    if (sending.has(id)) return unknown()
    sending.add(id)
    const storageKey = `task:${id}`
    let bodyFile: string | undefined, stored = false, dispatched = false
    try {
      if (await orca.storage.get(storageKey)) return unknown()
      const revision = routingRevision, config = await getConfig(), configStamp = JSON.stringify(config), execute = abortable(signal)
      const snapshot = await discover(config, { checkProviders: false, execute })
      const { catalog, seat } = await liveSeat(config, snapshot, input, execute)
      if (!snapshot.installed || !catalog.connection.matchesConfigured || !canQueueTask(seat)) return reject('This Pi seat isn’t available for messages.')
      const task = { ...messageRequest(input.message, id), id, destination: seat.session, bodyFile: taskBodyPath(config.root, id) }
      const rig = await rigInvocation(snapshot.tools.rig, snapshot.tools.node)
      await stageTaskBody(config.root, task)
      bodyFile = task.bodyFile
      const record = { id, destination: task.destination, summary: task.summary, bodyHash: taskHash(task.body), source: 'orca-gui@external', config: configStamp }
      await orca.storage.set(storageKey, record); stored = true
      await assertPodInstance(config, input.instanceKey)
      if (configurationWrites || routingRevision !== revision || signal.aborted) return reject('The instance changed or the send was canceled.')
      dispatched = true
      await run(rig.file, [...rig.args, ...queueCreateArgs(task)], { signal, timeout: 15000,
        env: { ...environment({ ...config, nodePath: snapshot.tools.node, tmuxPath: snapshot.tools.tmux }), OPENRIG_NO_KERNEL: '1' } })
      return { outcome: 'attempted', task: await checkTask(config, snapshot, record, execute) }
    } catch {
      return dispatched ? unknown() : reject('Couldn’t send to this Pi seat. Refresh and try again.')
    } finally {
      if (bodyFile) await unlink(bodyFile).catch(() => {})
      if (stored && !dispatched) await orca.storage.set(storageKey, null).catch(() => {})
      sending.delete(id)
    }
  })
  orca.panels.handle('pods.list', async (input, { signal }) => {
    const config = await getConfig(), { snapshot, execute } = await observationTools(config, signal)
    return readPodInventory(config, snapshot, input?.source || 'tui', execute)
  })
  orca.panels.handle('pods.edges', async (input, { signal }) => {
    const config = await getConfig(), { snapshot, execute } = await observationTools(config, signal)
    return readPodRelations(config, snapshot, input, { signal, execute })
  })
  orca.panels.handle('user.reports', async (input, { signal }) => {
    const config = await getConfig(), { snapshot, execute } = await observationTools(config, signal)
    return readUserReports(config, snapshot, input, { signal, execute })
  })
  orca.panels.handle('seat.report', async (input, { signal }) => {
    const config = await getConfig(), { snapshot, execute } = await observationTools(config, signal)
    return readSeatReport(config, snapshot, input, { signal, execute })
  })
  orca.panels.handle('pods.connect', async input => {
    if (typeof input.expectedKey !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedKey)) throw fail('invalid_instance', 'Refresh the observed instance before connecting')
    const config = await connectedPodConfig(await getConfig(), input.source, input.expectedKey)
    await storeConfig(config) // Plugin-owned routing only; no native config, daemon or seat is changed.
    return state()
  })
  orca.panels.handle('setup.prepare', async (input, { signal }) => {
    const config = await getConfig()
    const target = await workspace(input.workspaceId)
    if (input.podKey !== undefined) await assertPodInstance(config, input.instanceKey)
    const snapshot = await discover(config, { checkProviders: ['launch-team', 'launch-example'].includes(input.action) })
    if (input.action === 'start-daemon' && (input.daemonSource === undefined ? Boolean(config.instanceHome) : !/^[a-f0-9]{64}$/.test(input.daemonKey || ''))) throw fail('daemon_target_required', 'Select and check the exact OpenRig instance in Preparation first.')
    const daemon = input.action === 'start-daemon' ? await resolveDaemonStart(config, snapshot, input.daemonSource ?? 'configured', input.tuiPort, input.daemonKey) : null
    const consoleTarget = input.action === 'console' ? await resolveTuiConsole(config, snapshot, input.consoleSource ?? 'configured', input.instanceKey) : null
    let example, instructionSeat
    if (input.action === 'send-instruction') {
      const problem = instructionTextError(input.message)
      if (problem) throw fail('invalid_instruction', problem)
      if (typeof input.seatKey !== 'string' || !input.seatKey || input.seatKey.length > 1000) throw fail('seat_unavailable', 'Choose one seat from the refreshed list')
      instructionSeat = (await listInstructionSeats(config, snapshot)).find((seat: Seat) => seat.key === input.seatKey)
    }
    if (input.action === 'launch-seat' || input.action === 'create-task' || input.action === 'send-message') {
      if (input.action === 'create-task' || input.action === 'send-message') {
        const problem = input.action === 'send-message' ? instructionTextError(input.message) : taskTextError(input.summary, input.body)
        if (problem) throw fail('invalid_task', problem)
      }
      if (typeof input.seatKey !== 'string' || !input.seatKey || input.seatKey.length > 1000) throw fail('seat_unavailable', 'Choose one registered seat from the refreshed list')
      instructionSeat = (await listInstructionSeats(config, snapshot)).find((seat: Seat) => seat.key === input.seatKey)
    }
    if (['example-demo', 'stop-example', 'launch-example', 'launch-team'].includes(input.action)) await listSeats(config, snapshot)
    if (input.action === 'stop-example' || input.action === 'launch-example') {
      if (!/^[a-f0-9]{12}$/.test(input.exampleId || '')) throw fail('example_unowned', 'Choose a recorded demo')
      example = await orca.storage.get(`example:${input.exampleId}`)
    }
    if (input.podKey !== undefined && (typeof input.podKey !== 'string' || input.podKey.length > 1000 || !instructionSeat || podKeyOf(instructionSeat) !== input.podKey)) throw fail('pod_changed', 'The selected seat is not in the reviewed pod of this configured instance. Refresh pods; no operation was prepared.')
    const plan = await buildPlan(input.action, daemon?.config || consoleTarget?.config || config, snapshot, target, { spec: input.spec, example, seat: instructionSeat, message: input.message, summary: input.summary, body: input.body, daemon: daemon?.scope }, { signal })
    const scoped = input.podKey ? { ...plan, pod: { key: input.podKey, rigId: instructionSeat.rigId, podId: instructionSeat.podId, namespace: instructionSeat.podNamespace, instanceKey: input.instanceKey!, endpoint: `http://127.0.0.1:${config.daemonPort}` } } : plan
    return plans.add(consoleTarget ? { ...scoped, console: consoleTarget.scope } : scoped, fingerprint(config, target))
  })
  orca.panels.handle('setup.execute', async (input, { signal }) => {
    const config = await getConfig()
    const target = await workspace(input.workspaceId)
    // Never accept a shell command supplied by the panel: consume the exact server-side plan.
    const plan = plans.consume(input.planId, fingerprint(config, target))
    if (plan.pod) await assertPodInstance(config, plan.pod.instanceKey)
    const execute = abortable(signal)
    if (plan.action === 'start-daemon') {
      if (!plan.daemon) throw fail('daemon_target_required', 'Prepare a new instance-bound review.')
      await recheckDaemonStart(config, await discover(config, { checkProviders: false, execute }), plan.daemon, { execute })
    }
    if (signal.aborted) throw fail('cancelled', 'Cancelled before creating a result terminal.')
    if (plan.action === 'console') {
      if (!plan.console) throw fail('console_changed', 'The TUI review is not instance-bound. Prepare a new review.')
      await recheckTuiConsole(config, await discover(config, { checkProviders: false, execute }), plan.console, { execute })
    }
    if (plan.action === 'send-instruction') {
      const target = plan.instruction
      const current = target && (await listInstructionSeats(config, await discover(config, { checkProviders: false, execute }), execute)).find((seat: Seat) => seat.key === target.key)
      if (!canInstruct(current) || current.session !== target?.session || current.runtime !== target?.runtime || (plan.pod && podKeyOf(current) !== plan.pod.key)) throw fail('seat_unavailable', 'The reviewed agent is no longer available and idle. No result terminal was created; refresh before preparing another instruction.')
    }
    if (plan.seatLaunch || plan.queueTask) {
      const reviewed = plan.seatLaunch || plan.queueTask
      const current = (await listInstructionSeats(config, await discover(config, { checkProviders: false, execute }), execute)).find((seat: Seat) => seat.key === reviewed.key)
      if (plan.pod && podKeyOf(current) !== plan.pod.key) throw fail('pod_changed', 'The selected seat changed pods or is unavailable. Refresh before another review; no terminal was created.')
      if (plan.seatLaunch) {
        if (current?.status === 'running') return { noOp: true as const, detail: 'OpenRig reports the seat is already running and was left unchanged. No launch command or result terminal was created.' }
        if (input.acceptStartupRisk !== true) throw fail('startup_consent_required', 'Acknowledge the unverified native startup settings before starting a seat')
        if (!canStartSeat(current) || !sameSeatDefinition(current, plan.seatLaunch)) throw fail('seat_unavailable', 'The reviewed seat definition or availability changed. Refresh and review again; nothing was launched.')
      } else if (!canQueueTask(current) || current.session !== plan.queueTask.destination || current.runtime !== plan.queueTask.runtime) throw fail('seat_unavailable', 'The reviewed task recipient changed. No queue create was requested.')
    }
    if (plan.launchReview) await stageLaunchProgram(plan.launchReview)
    if (plan.queueTask) {
      const task = plan.queueTask
      await stageTaskBody(config.root, task)
      // Save intent before the possibly ambiguous terminal operation, so read-only reconciliation remains available.
      await orca.storage.set(`task:${task.id}`, { id: task.id, destination: task.destination, summary: task.summary, bodyHash: taskHash(task.body), source: 'orca-gui@external', config: JSON.stringify(config) })
    }
    const staged = await stageAction(config.root, plan.command)
    if (signal.aborted) {
      // No terminal API has been called. Once it has, preserve intent for uncertain dispatch.
      await Promise.allSettled([unlink(staged.file), ...(plan.queueTask ? [unlink(plan.queueTask.bodyFile), orca.storage.set(`task:${plan.queueTask.id}`, null)] : [])])
      throw fail('cancelled', 'Cancelled before creating a result terminal.')
    }
    const result = await createTerminalView(orca, target, plan.title, staged.command)
    const accepted = plan.queueTask ? { ...result, task: { id: plan.queueTask.id, destination: plan.queueTask.destination, registration: 'unverified' as const, state: 'unknown', detail: 'A create request was opened. Check registration before retrying; a task ID is not proof of persistence or completion.' } } : result
    const receipt = plan.example && plan.action !== 'stop-example'
      ? await persistTerminalReceipt(orca.storage, `example:${plan.example.id}`, plan.example, accepted) : accepted
    return receipt
  })
  orca.panels.handle('task.check', async (input, { signal }) => {
    if (!validTaskId(input.id)) throw fail('task_unowned', 'Choose a task ID prepared by this plugin')
    const record = await orca.storage.get(`task:${input.id}`)
    if (!record || typeof record !== 'object' || Array.isArray(record) || record.id !== input.id || typeof record.config !== 'string' || typeof record.destination !== 'string' || typeof record.summary !== 'string' || typeof record.bodyHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.bodyHash) || (record.source !== undefined && record.source !== 'orca-gui@external')) throw fail('task_unowned', 'No saved request exists for this ID; check the original outcome before any retry')
    const config = await getConfig(), execute = abortable(signal)
    return checkTask(config, await discover(config, { checkProviders: false, execute }), record, execute)
  })
  orca.panels.handle('terminal.reveal', async input => {
    if (typeof input.terminalId !== 'string' || !/^term_[a-zA-Z0-9-]+$/.test(input.terminalId) || input.terminalId.length > 200) throw fail('terminal_unowned', 'Choose a terminal created by this plugin')
    const owned = await orca.storage.get(`terminal:${input.terminalId}`)
    if (!owned || typeof owned !== 'object' || Array.isArray(owned) || owned.terminalId !== input.terminalId || typeof owned.workspaceId !== 'string') throw fail('terminal_unowned', 'No saved receipt for this terminal. Use its displayed recovery command; do not repeat the original action.')
    await workspace(owned.workspaceId)
    return revealTerminal(owned)
  })
  orca.panels.handle('examples.list', async () => {
    const config = await getConfig()
    const keys = (await orca.storage.keys()).filter(key => /^example:[a-f0-9]{12}$/.test(key))
    const records = await Promise.all(keys.map(key => orca.storage.get(key)))
    return { examples: records.filter(record => record && typeof record === 'object' && !Array.isArray(record) && record.configRoot === config.root).map(record => record as unknown as ExampleRecord) }
  })
  orca.panels.handle('seats.list', async (_input, { signal }) => {
    const config = await getConfig(), execute = abortable(signal)
    return { seats: await listSeats(config, await discover(config, { checkProviders: false, execute }), execute) }
  })
}
