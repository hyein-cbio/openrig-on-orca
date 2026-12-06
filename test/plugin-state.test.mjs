import test from 'node:test'
import assert from 'node:assert/strict'
import { createPluginSession } from '../src/plugin-state.mjs'
import { podsFromSeats, operationInstance } from '../src/pods.mjs'

const env = { config: { provider: 'none', root: '/fixture/data', daemonPort: '43811' },
  workspaces: [{ id: 'work', name: 'Fixture', path: '/fixture/project', hostId: 'local' }],
  snapshot: { installed: true, ready: true, stage: 'ready', tools: { node: '/fixture/node', npm: '/fixture/npm', rig: '/fixture/rig', tmux: '/fixture/tmux', claude: '/fixture/claude', codex: '/fixture/codex' }, providers: [], sqlite: { status: 'verified', detail: 'Fixture' } },
  daemon: { status: 'reachable', detail: 'Fixture endpoint' } }
const seat = { key: '["rig-1","dev.worker"]', rigId: 'rig-1', rigName: 'demo', logicalId: 'dev.worker', podId: 'pod-1', podNamespace: 'dev', session: 'dev-worker@demo', runtime: 'pi', status: 'running', activity: 'idle', attention: false }
function fixture(overrides = {}) {
  const calls = []
  const handlers = { 'environment.scan': () => structuredClone(env), 'examples.list': () => ({ examples: [] }), 'seats.list': () => ({ seats: [structuredClone(seat)] }),
    'instance.inspect': ({ source }) => ({ source, key: (source === 'configured' ? 'b' : 'a').repeat(64), status: 'blocked', portRequired: false, detail: 'Fixture daemon is reachable' }), ...overrides }
  handlers['pods.list'] ||= async ({ source = 'tui' } = {}) => {
    const seats = (await handlers['seats.list']()).seats, configured = source === 'configured', port = configured ? '43811' : '7433'
    return { connection: { source, key: (configured ? 'b' : 'a').repeat(64), home: configured ? '/fixture/data/instance' : '/fixture/native', port, endpoint: `http://127.0.0.1:${port}`, matchesConfigured: true }, observedAt: Date.now(), pods: podsFromSeats(seats), seats }
  }
  const session = createPluginSession(async (name, input, options) => { calls.push({ name, input, options }); if (!handlers[name]) throw new Error(`Unexpected request: ${name}`); return handlers[name](input) })
  return { session, state: session.state, calls }
}
const plan = extra => ({ id: 'plan-fixture', workspaceId: 'work', expires: Date.now() + 60000, title: 'Fixture', command: 'never executed here', source: 'https://example.invalid', writes: [], warnings: [], ...extra })
async function ready(f) { await f.session.scan(); f.session.selectWorkspace('work'); f.session.selectPod(JSON.stringify([seat.rigId, seat.podId])) }

const reportResult = (input, extra = {}) => ({ instanceKey: input.instanceKey, podKey: input.podKey, seatKey: input.seatKey, rigId: seat.rigId, reportingSeat: 'demo / dev.worker', sources: input.sources, observedAt: 1234567890, status: 'ready', truncated: false, notes: ['Original request resolution, no delivery claim'], reports: [{ id: 'qitem-user-fixture', title: 'Original request title', source: input.sources[0], destination: seat.session, state: 'done', updatedAt: '2026-01-01T12:00:00Z', body: 'Original final result', preview: 'Original final result', bodyBytes: 21, totalBytes: 21, truncated: false }], ...extra })
test('user result reports are explicitly loaded without a workspace, preserve reviews/drafts and never join automatic observations', async () => {
  const f = fixture({ 'user.reports': reportResult }); await ready(f); f.session.selectReportingSeat(seat.key)
  f.session.selectWorkspace(''); f.session.editInput('instruction', 'Preserve this draft'); f.state.plan = plan()
  await f.session.loadUserReports(); assert.equal(f.state.userReports.reports[0].body, 'Original final result'); assert.equal(f.state.plan.id, 'plan-fixture'); assert.equal(f.state.input.instruction, 'Preserve this draft'); assert.equal(f.state.reportSeatPinned, true)
  await f.session.refreshPods(); assert.equal(f.calls.filter(c => c.name === 'user.reports').length, 1); assert.equal(f.calls.some(c => c.name === 'setup.execute'), false)
  f.session.editRequestSources('orca-gui@external'); assert.equal(f.state.userReports, null)
  await f.session.loadUserReports(); assert.deepEqual(f.calls.filter(c => c.name === 'user.reports').at(-1).input.sources, ['orca-gui@external'])
  f.session.editRequestSources('peer@demo'); await f.session.loadUserReports(); assert.equal(f.calls.filter(c => c.name === 'user.reports').length, 2)
})
test('failed stored-report reads retain a visibly older successful snapshot and a disappeared reporting seat is never replaced silently', async () => {
  let unavailable = false, current = [structuredClone(seat)]
  const f = fixture({ 'seats.list': () => ({ seats: current }), 'user.reports': input => reportResult(input, unavailable ? { status: 'unverified', reports: [] } : {}) })
  await ready(f); f.session.selectReportingSeat(seat.key); await f.session.loadUserReports(); const previous = f.state.userReports
  unavailable = true; await f.session.loadUserReports(); assert.equal(f.state.userReports, previous); assert.match(f.state.userReportError, /showing the last snapshot/)
  current = [{ ...seat, key: '["rig-1","dev.other"]', logicalId: 'dev.other', session: 'dev-other@demo' }]
  await f.session.refreshPods(); await f.session.refreshPods(); assert.equal(f.state.reportSeatKey, ''); assert.equal(f.state.reportSeatPinned, true); assert.equal(f.state.userReports, null)
})
test('a late stored-report response cannot repopulate report bodies after disposal', async () => {
  let finish, context
  const f = fixture({ 'user.reports': input => { context = input; return new Promise(resolve => { finish = resolve }) } }); await ready(f); f.session.selectReportingSeat(seat.key)
  const pending = f.session.loadUserReports(); f.session.dispose(); finish(reportResult(context)); await pending
  assert.equal(f.state.userReports, null); assert.equal(f.state.reportSeatKey, '')
})
test('Preparation selects the observed instance, Dashboard navigation preserves it and TUI review needs no pod', async () => {
  const f = fixture({ 'setup.prepare': input => plan({ action: input.action }) }); await f.session.scan(); f.session.selectWorkspace('work')
  await f.session.selectInventorySource('configured'); const count = f.calls.length
  assert.equal(f.session.switchView('dashboard'), true); assert.equal(f.calls.length, count); assert.equal(f.state.view, 'dashboard'); assert.equal(f.state.inventorySource, 'configured'); assert.equal(f.state.podKey, '')
  assert.equal(f.state.inventory.connection.key, 'b'.repeat(64)); assert.equal(f.state.inventory.connection.source, 'configured')
  assert.equal(f.calls.filter(c => c.name === 'pods.list').at(-1).input.source, 'configured'); assert.equal(f.calls.some(c => c.name === 'config.save' || c.name === 'setup.execute'), false)
  assert.equal(f.session.canPrepare('console', { consoleSource: 'configured' }), true)
  const connection = f.state.inventory.connection
  assert.equal(f.session.canPrepare('console', { consoleSource: connection.source, instanceKey: connection.key }), true)
  await f.session.prepare('console', { consoleSource: connection.source, instanceKey: connection.key }); const input = f.calls.filter(c => c.name === 'setup.prepare').at(-1).input
  assert.equal(input.instanceKey, 'b'.repeat(64)); assert.equal(input.consoleSource, 'configured'); assert.equal(input.podKey, undefined)
  f.session.setDiagramSource('yaml')
  const checked = { consoleSource: 'configured', instanceKey: connection.key }
  assert.equal(f.session.canPrepare('console', checked), false)
  f.session.switchView('preparation'); assert.equal(f.session.canPrepare('console', checked), true)
  await f.session.prepare('console', checked); assert.equal(f.calls.at(-1).input.instanceKey, connection.key)
  f.session.switchView('dashboard'); f.session.setDiagramSource('inventory'); assert.equal(f.state.diagramSource, 'inventory'); assert.equal(f.state.inventorySource, 'configured')
  f.session.editConfig('daemonPort', '17459'); const readCount = f.calls.length; await f.session.selectInventorySource('tui'); assert.equal(f.state.inventorySource, 'configured'); assert.equal(f.calls.length, readCount)
})
test('offline existing instance needs a checked port, workspace and one-use review; routing stays unchanged', async () => {
  const f = fixture({ 'pods.list': () => { throw new Error('Offline') }, 'instance.inspect': ({ source, tuiPort }) => ({ source, home: source === 'tui' ? '/fixture/.openrig' : '/fixture/data/instance', port: source === 'tui' ? tuiPort || '' : '43811', portRequired: source === 'tui', key: 'c'.repeat(64), status: source === 'tui' && !tuiPort ? 'port-required' : 'startable', detail: 'Fixture check' }), 'setup.prepare': input => plan({ action: input.action }), 'setup.execute': () => ({ terminalId: 'fixture' }) })
  await f.session.scan(); assert.equal(f.state.daemonTarget.status, 'port-required'); assert.equal(f.session.canPrepare('start-daemon'), false)
  f.session.editTuiPort('7433'); assert.equal(f.session.canPrepare('start-daemon'), false)
  await f.session.refreshPods(); assert.match(f.session.daemonStartReason(), /workspace/); f.session.selectWorkspace('work')
  await f.session.prepare('start-daemon'); assert.deepEqual(f.calls.at(-1).input, { action: 'start-daemon', workspaceId: 'work', spec: '', daemonSource: 'tui', daemonKey: 'c'.repeat(64), tuiPort: '7433' })
  await f.session.selectInventorySource('configured'); assert.equal(f.state.plan, null); await f.session.confirm()
  assert.equal(f.calls.some(c => c.name === 'setup.execute'), false)
  await f.session.selectInventorySource('tui'); await f.session.prepare('start-daemon'); await f.session.confirm()
  assert.equal(f.calls.filter(c => c.name === 'setup.execute').length, 1); assert.equal(f.session.canPrepare('start-daemon'), false)
  assert.equal(f.state.inventorySource, 'tui'); assert.deepEqual(f.state.env.config, env.config)
  f.session.editTuiPort('7434'); assert.equal(f.state.tuiPort, '7434'); assert.equal(f.session.canPrepare('start-daemon'), false)
  assert.equal(f.calls.some(c => c.name === 'config.save' || c.name === 'pods.connect'), false)
})
test('the TUI port remains editable after a failed check and its old review is unavailable', async () => {
  let offline = false
  const f = fixture({ 'pods.list': () => {
    if (offline) throw new Error('Fixture daemon offline')
    return { connection: { source: 'tui', key: 'a'.repeat(64), port: '7433', matchesConfigured: false }, pods: podsFromSeats([seat]), seats: [seat], observedAt: Date.now() }
  }, 'instance.inspect': ({ source, tuiPort }) => {
    if (tuiPort === 'bad') throw new Error('Fixture check failed')
    return { source, portRequired: true, key: 'e'.repeat(64), status: tuiPort ? 'startable' : 'port-required', detail: 'Fixture' }
  } }); await ready(f)
  f.session.editTuiPort('bad')
  assert.equal(f.session.canPrepare('console', { consoleSource: 'tui', instanceKey: 'a'.repeat(64) }), false)
  await f.session.refreshPods(); assert.equal(f.state.daemonTarget.portRequired, true); assert.match(f.state.daemonCheckError, /Could not check/)
  offline = true
  f.session.editTuiPort('7444'); assert.equal(f.state.tuiPort, '7444'); assert.equal(f.session.canPrepare('start-daemon'), false)
  await f.session.refreshPods(); assert.equal(f.calls.filter(c => c.name === 'instance.inspect').at(-1).input.tuiPort, '7444'); assert.equal(f.state.daemonCheckError, '')
  assert.equal(f.session.canPrepare('console', { consoleSource: 'tui', instanceKey: 'a'.repeat(64) }), false, 'The retained inventory reports a different port')
  assert.equal(f.session.canPrepare('start-daemon'), true, 'A stale inventory must not override a current checked start target')
})
test('the panel only navigates between Preparation and Dashboard, without execution or extra requests', async () => {
  const f = fixture(); await ready(f)
  assert.equal(f.state.view, 'preparation'); assert.equal(f.state.daemonCheckError, '')
  f.session.editInput('instruction', 'Keep this draft')
  const count = f.calls.length
  assert.equal(f.session.switchView('dashboard'), true)
  assert.equal(f.session.switchView('messages'), false)
  assert.equal(f.session.switchView('topology'), false)
  f.session.switchView('preparation')
  assert.equal(f.state.input.instruction, 'Keep this draft')
  assert.equal(f.calls.length, count)
  assert.deepEqual(f.calls.map(c => c.name), ['environment.scan', 'examples.list', 'instance.inspect', 'pods.list'])
})
test('Dashboard messages follow the explicit seat selection and never move a draft to another recipient', async () => {
  const other = { ...seat, key: 'reviewer', logicalId: 'reviewer', runtime: 'codex', session: 'reviewer@demo' }
  const f = fixture({ 'seats.list': () => ({ seats: [seat, other] }), 'setup.prepare': input => plan({ action: input.action, instruction: { key: input.seatKey, session: seat.session, text: input.message } }) }); await ready(f)
  const pod = f.state.podKey, instance = f.state.inventory.connection.key
  assert.equal(f.session.selectMessageSeat(seat.key), false)
  f.session.switchView('dashboard'); const countBefore = f.calls.length
  assert.equal(f.session.selectMessageSeat('unknown'), false)
  assert.equal(f.session.selectMessageSeat(seat.key), true)
  f.session.editInput('instruction', 'Draft stays here')
  assert.equal(f.calls.length, countBefore)
  await f.session.prepare('send-message'); assert.equal(f.state.plan.instruction.text, 'Draft stays here')
  const input = f.calls.filter(c => c.name === 'setup.prepare').at(-1).input
  assert.equal(input.podKey, pod); assert.equal(input.instanceKey, instance); assert.equal(input.seatKey, seat.key)
  assert.equal(f.session.selectMessageSeat(other.key), false)
  const count = f.calls.length; f.session.switchView('preparation'); assert.equal(f.state.plan, null); f.session.switchView('dashboard')
  assert.equal(f.state.podKey, pod); assert.equal(f.state.input.instruction, 'Draft stays here'); assert.equal(f.state.input.instructionSeat, seat.key)
  assert.equal(f.session.selectMessageSeat(other.key), true); assert.equal(f.state.input.instruction, '')
  assert.equal(f.session.canPrepare('send-message'), false)
  assert.equal(f.calls.length, count); assert.equal(f.calls.some(c => c.name === 'setup.execute' || c.name === 'pods.connect'), false)
})
test('Dashboard messages queue one request for a busy seat and reads its stored reply without another send', async () => {
  const id = `qitem-orca-${'c'.repeat(32)}`, resolution = { body: '<b>Stored answer</b>', bytes: 20, totalBytes: 20, truncated: false }
  const f = fixture({ 'seats.list': () => ({ seats: [{ ...seat, activity: 'working' }] }), 'setup.prepare': input => plan({ action: input.action, instruction: { text: input.message }, queueTask: { id, destination: seat.session, summary: 'Message', body: input.message } }), 'setup.execute': () => { throw new Error('Ambiguous request outcome') }, 'task.check': () => ({ id, destination: seat.session, registration: 'verified', state: 'done', detail: 'Stored native result', resolution }) })
  await ready(f); f.session.switchView('dashboard'); assert.equal(f.session.selectMessageSeat(seat.key), true); f.session.editInput('instruction', 'Keep request')
  assert.equal(f.session.canPrepare('send-message'), true); assert.equal(f.session.canPrepare('send-instruction'), false)
  await f.session.prepare('send-message'); assert.equal(f.calls.filter(c => c.name === 'setup.prepare').at(-1).input.seatKey, seat.key)
  await f.session.confirm(); assert.equal(f.state.plan, null); assert.equal(f.state.task.id, id); assert.equal(f.state.input.instruction, 'Keep request')
  await f.session.confirm(); await f.session.checkTask(); assert.equal(f.state.task.resolution.body, resolution.body); assert.equal(f.calls.filter(c => c.name === 'setup.execute').length, 1)
  f.session.dispose()
})
test('disposal clears stored task replies and discards late success/error without callbacks or new reads', async () => {
  for (const fails of [false, true]) {
    let settle, calls = 0, updates = 0
    const session = createPluginSession(() => { calls++; return new Promise((resolve, reject) => { settle = fails ? () => reject(new Error('Late failure')) : resolve }) }, () => updates++)
    const id = `qitem-orca-${'e'.repeat(32)}`, resolution = { body: 'Private reply fixture', bytes: 21, totalBytes: 21, truncated: false }
    session.state.env = structuredClone(env); session.state.draft = { ...env.config }
    session.state.task = { id, destination: seat.session, registration: 'verified', state: 'done', resolution }
    const pending = session.checkTask(); session.dispose(); session.dispose(); const count = updates
    assert.equal(session.state.task, null)
    settle({ id, destination: seat.session, registration: 'verified', state: 'done', resolution }); await pending
    assert.equal(session.state.task, null); assert.equal(session.state.error, ''); assert.equal(updates, count)
    await session.checkTask(); assert.equal(calls, 1); assert.equal(session.canPrepare('install-tmux'), false)
  }
})
test('disposal discards in-flight outbound preview content and prevents further preview reads', async () => {
  let finish
  const f = fixture({ 'seat.report': () => new Promise(resolve => { finish = resolve }) }); await ready(f)
  const pending = f.session.readReport(seat.key); f.session.dispose()
  finish({ instanceKey: 'a'.repeat(64), podKey: f.state.podKey, seatKey: seat.key, status: 'recorded', preview: 'Private reply', totalBytes: 13 })
  const result = await pending; assert.equal(result.status, 'unverified'); assert.equal(result.preview, undefined)
  await f.session.readReport(seat.key); assert.equal(f.calls.filter(c => c.name === 'seat.report').length, 1)
})
test('request reply reads reject changed IDs and oversized or unverified bodies', async () => {
  const id = `qitem-orca-${'d'.repeat(32)}`
  for (const extra of [{ id: 'other' }, { resolution: { body: 'x'.repeat(16385), bytes: 16385, totalBytes: 16385, truncated: false } }, { registration: 'unverified', resolution: { body: 'x', bytes: 1, totalBytes: 1, truncated: false } }]) {
    const f = fixture({ 'task.check': () => ({ id, destination: seat.session, registration: 'verified', state: 'done', ...extra }) }); await ready(f); const previous = { id, destination: seat.session, registration: 'unverified', state: 'unknown' }; f.state.task = previous
    await f.session.checkTask(); assert.equal(f.state.task, previous); assert.ok(f.state.error); f.session.dispose()
  }
})
test('read-only environment discovery never blocks access to the dashboard', async () => {
  let finish
  const f = fixture({ 'environment.scan': () => new Promise(resolve => { finish = resolve }) })
  const scan = f.session.scan()
  assert.equal(f.state.busyKind, 'read'); assert.equal(f.session.switchView('dashboard'), true)
  finish(structuredClone(env)); await scan
  assert.equal(f.state.view, 'dashboard'); assert.equal(f.state.busy, false)
  assert.deepEqual(f.calls.map(c => c.name), ['environment.scan', 'examples.list', 'instance.inspect', 'pods.list'])
})
test('standalone preview cannot call a worker or enable mutations', async () => {
  const session = createPluginSession(null)
  session.selectWorkspace('work')
  assert.equal(session.canPrepare('install-tmux'), false)
  await session.scan()
  assert.match(session.state.error, /Read-only preview/)
  assert.equal(session.switchView('dashboard'), true)
})
test('instruction review and confirmation use the same server plan and never send a command from the UI', async () => {
  const f = fixture({ 'setup.prepare': input => plan({ action: input.action, instruction: { key: seat.key, session: seat.session, runtime: seat.runtime, text: input.message } }), 'setup.execute': () => ({ terminalId: 'term-result', visibility: 'unverified', recoveryCommand: 'recover-existing' }) })
  await ready(f); await f.session.refreshSeats(); f.session.switchView('dashboard')
  f.session.editInput('instructionSeat', seat.key); f.session.editInput('instruction', 'Inspect the fixture')
  await f.session.prepare('send-instruction')
  assert.equal(f.calls.some(c => c.name === 'setup.execute'), false)
  assert.equal(f.state.plan.instruction.text, 'Inspect the fixture')
  await f.session.confirm()
  const execution = f.calls.find(c => c.name === 'setup.execute')
  assert.deepEqual(execution.input, { planId: 'plan-fixture', workspaceId: 'work' })
  assert.equal(f.state.receipt.terminalId, 'term-result'); assert.equal(f.state.input.instruction, '')
  await f.session.confirm(); assert.equal(f.calls.filter(c => c.name === 'setup.execute').length, 1)
})
test('Live Agent sends once to the exact scoped Pi seat without a workspace and retains an ambiguous ID', async () => {
  const other = { ...seat, key: 'reviewer', logicalId: 'reviewer', session: 'reviewer@demo' }
  let finish, result
  const f = fixture({ 'seats.list': () => ({ seats: [seat, other] }),
    'live-message.send': input => {
      result = { id: input.requestId, destination: input.session, registration: 'verified', state: 'pending' }
      return new Promise((resolve, reject) => { finish = reject })
    },
    'task.check': () => result })
  await ready(f); f.session.switchView('dashboard'); f.session.selectWorkspace('')
  f.session.editInput('instructionSeat', other.key); f.session.editInput('instruction', 'Separate Dashboard message draft')
  const scope = { source: 'tui', instanceKey: f.state.inventory.connection.key, podKey: f.state.podKey, seatKey: seat.key, session: seat.session }
  const otherScope = { ...scope, seatKey: other.key, session: other.session }
  f.session.editLiveMessage(scope, 'Follow up')
  assert.equal(f.session.liveMessageText(otherScope), '')
  assert.equal(f.session.canSendLiveMessage({ ...scope, runtime: 'fx' }), false)
  assert.equal(f.session.canSendLiveMessage({ ...scope, session: other.session }), false)
  const sending = f.session.sendLiveMessage(scope); await f.session.sendLiveMessage(scope)
  assert.equal(f.session.liveMessageStatus(scope).phase, 'sending')
  finish(new Error('Lost response')); await sending
  assert.equal(f.session.liveMessageStatus(scope).task.registration, 'unverified')
  assert.equal(f.session.canSendLiveMessage(scope), false)
  assert.equal(f.session.liveMessageStatus(otherScope), null)
  await f.session.sendLiveMessage(scope)
  const sent = f.calls.filter(c => c.name === 'live-message.send')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].input, { ...scope, requestId: result.id, message: 'Follow up' })
  assert.equal(f.calls.some(c => c.name === 'setup.prepare' || c.name === 'setup.execute'), false)
  await f.session.checkLiveMessage(scope)
  assert.equal(f.session.liveMessageStatus(scope).task.state, 'pending')
  assert.equal(f.session.liveMessageText(scope), '')
  f.session.editLiveMessage(scope, 'Follow up'); await f.session.checkLiveMessage(scope)
  assert.equal(f.session.liveMessageText(scope), 'Follow up')
  assert.equal(f.state.input.instructionSeat, other.key)
  assert.equal(f.state.input.instruction, 'Separate Dashboard message draft')
  f.session.dispose()
})

test('successful message and durable-task confirmations clear only their own input drafts', async () => {
  for (const action of ['send-message', 'create-task']) {
    const id = `qitem-orca-${'b'.repeat(32)}`, f = fixture({ 'setup.prepare': input => plan({ action: input.action, ...(action === 'send-message' ? { instruction: { text: input.message } } : {}), queueTask: { id, destination: seat.session } }), 'setup.execute': () => ({ terminalId: 'term-fixture', task: { id, destination: seat.session, registration: 'unverified', state: 'unknown' } }) })
    await ready(f); f.session.editInput('instructionSeat', seat.key); f.session.editInput('instruction', 'Message draft'); f.session.editInput('taskSeat', seat.key); f.session.editInput('summary', 'Task title draft'); f.session.editInput('body', 'Task body draft')
    await f.session.prepare(action); await f.session.confirm(); assert.equal(f.state.task.id, id)
    assert.equal(f.state.input.instruction, action === 'send-message' ? '' : 'Message draft'); assert.equal(f.state.input.instructionSeat, action === 'send-message' ? '' : seat.key)
    assert.equal(f.state.input.taskSeat, action === 'create-task' ? '' : seat.key); assert.equal(f.state.input.summary, action === 'create-task' ? '' : 'Task title draft'); assert.equal(f.state.input.body, action === 'create-task' ? '' : 'Task body draft')
    f.session.dispose()
  }
})
test('editing a destination, content or view invalidates review and preserves unrelated drafts', async () => {
  const f = fixture({ 'setup.prepare': () => plan({ action: 'install-tmux' }) }); await ready(f)
  await f.session.prepare('install-tmux'); f.session.editInput('body', 'Task draft'); assert.equal(f.state.plan, null)
  await f.session.prepare('install-tmux'); f.session.switchView('dashboard'); assert.equal(f.state.plan, null)
  assert.equal(f.state.input.body, 'Task draft')
  await f.session.prepare('install-tmux'); f.session.selectWorkspace(''); assert.equal(f.state.plan, null)
})
test('single-seat start requires risk acknowledgment and handles an already-running no-op without a receipt', async () => {
  const stopped = { ...seat, session: '', status: 'not-started', activity: 'unknown' }
  const f = fixture({ 'seats.list': () => ({ seats: [stopped] }), 'setup.prepare': () => plan({ action: 'launch-seat', seatLaunch: stopped }), 'setup.execute': () => ({ noOp: true, detail: 'Reported running; left unchanged.' }) })
  await ready(f); await f.session.refreshSeats(); await f.session.prepare('launch-seat', { seatKey: seat.key })
  await f.session.confirm(); assert.equal(f.calls.some(c => c.name === 'setup.execute'), false)
  f.session.acknowledge(true); await f.session.confirm()
  assert.deepEqual(f.calls.find(c => c.name === 'setup.execute').input, { planId: 'plan-fixture', workspaceId: 'work', acceptStartupRisk: true })
  assert.equal(f.state.receipt, null); assert.match(f.state.notice, /left unchanged/)
})
test('an ambiguous task confirmation retains its fixed ID, clears the review and never retries', async () => {
  const id = 'qitem-orca-' + 'a'.repeat(32)
  const f = fixture({ 'seats.list': () => ({ seats: [{ ...seat, activity: 'working' }] }), 'setup.prepare': input => plan({ action: 'create-task', queueTask: { id, destination: seat.session, summary: input.summary, body: input.body } }), 'setup.execute': () => { throw new Error('Ambiguous timeout') }, 'task.check': () => ({ id, destination: seat.session, registration: 'verified', state: 'pending', detail: 'Matching row exists, not completion.' }) })
  await ready(f); await f.session.refreshSeats(); f.session.editInput('taskSeat', seat.key); f.session.editInput('summary', 'Inspect fixture'); f.session.editInput('body', 'Line one\nLine two')
  await f.session.prepare('create-task'); await f.session.confirm()
  assert.equal(f.state.task.id, id); assert.equal(f.state.task.registration, 'unverified'); assert.equal(f.state.plan, null)
  assert.match(f.state.error, /Ambiguous/)
  await f.session.confirm(); await f.session.checkTask()
  assert.equal(f.state.task.registration, 'verified'); assert.equal(f.calls.filter(c => c.name === 'setup.execute').length, 1)
})
test('accepted example receipts survive a failed example refresh and do not duplicate execution', async () => {
  let reads = 0
  const f = fixture({ 'examples.list': () => { if (++reads > 1) throw new Error('Refresh failed'); return { examples: [] } }, 'setup.prepare': () => plan({ action: 'example-demo', example: { id: '0123456789ab' } }), 'setup.execute': () => ({ terminalId: 'term-example' }) })
  await ready(f); await f.session.prepare('example-demo'); await f.session.confirm()
  assert.equal(f.state.receipt.terminalId, 'term-example'); assert.match(f.state.warning, /terminal was created.*Do not repeat/)
  assert.equal(f.calls.filter(c => c.name === 'setup.execute').length, 1)
})
for (const [failure, reveal] of [
  ['unverified tab', input => ({ terminalId: input.terminalId, visibility: 'unverified' })],
  ['missing receipt', () => { throw new Error('No saved receipt') }]
]) test(`explicit reveal failure (${failure}) dismisses the result without repeating the TUI action`, async () => {
  const f = fixture({
    'setup.prepare': () => plan({ action: 'console' }),
    'setup.execute': () => ({ terminalId: 'term_tui', visibility: 'unverified' }),
    'terminal.reveal': reveal
  })
  await ready(f)
  await f.session.prepare('console', { consoleSource: 'tui', instanceKey: f.state.inventory.connection.key })
  await f.session.confirm()
  assert.equal(f.state.receipt.terminalId, 'term_tui') // Keep the first receipt for manual recovery.
  const index = f.calls.length
  await f.session.reveal()
  await f.session.reveal() // No stale handle to retry.
  assert.deepEqual(f.calls.slice(index).map(c => c.name), ['terminal.reveal'])
  assert.equal(f.state.receipt, null)
  assert.equal(f.state.plan, null)
  assert.equal(f.state.busy, false)
  assert.equal(f.state.view, 'preparation')
  assert.equal(f.state.workspaceId, 'work')
  assert.equal(f.session.selectedPod().rigId, seat.rigId)
  assert.match(f.state.notice, /No command was repeated/)
})
test('pod selection is independent of terminal destination and filters identical namespaces by rig', async () => {
  const other = { ...seat, rigId: 'rig-2', rigName: 'other', key: '["rig-2","dev.worker"]' }
  const f = fixture({ 'seats.list': () => ({ seats: [seat, other] }), 'setup.prepare': input => plan({ action: input.action, instruction: { session: seat.session } }) })
  await f.session.scan(); assert.equal(f.state.podKey, '')
  f.session.selectPod(JSON.stringify([seat.rigId, seat.podId])); assert.equal(f.session.podSeats().length, 1)
  assert.equal(f.state.workspaceId, ''); f.session.selectWorkspace('work'); assert.equal(f.session.selectedPod().rigId, 'rig-1')
  f.session.editInput('instructionSeat', seat.key); f.session.editInput('instruction', 'Inspect fixture'); await f.session.prepare('send-instruction')
  assert.equal(f.calls.find(c => c.name === 'setup.prepare').input.podKey, JSON.stringify([seat.rigId, seat.podId]))
  f.session.selectPod(JSON.stringify([other.rigId, other.podId])); assert.equal(f.state.plan, null); assert.equal(f.state.input.instructionSeat, '')
  assert.equal(f.state.input.instruction, 'Inspect fixture'); assert.equal(f.session.podSeats()[0].rigId, 'rig-2')
  assert.equal(f.session.canPrepare('launch-seat', { seatKey: seat.key }), false)
})
test('observing another instance cannot silently enable operations or persist a connection', async () => {
  let connected = false
  const connection = { source: 'tui', key: 'a'.repeat(64), home: '/fixture/native', port: '7433', endpoint: 'http://127.0.0.1:7433' }
  const f = fixture({ 'pods.list': () => ({ connection: { ...connection, matchesConfigured: connected }, observedAt: Date.now(), pods: podsFromSeats([seat]), seats: [seat] }), 'pods.connect': input => { assert.equal(input.expectedKey, connection.key); connected = true; return { ...structuredClone(env), config: { ...env.config, instanceHome: connection.home, daemonPort: connection.port } } } })
  await ready(f); f.session.editInput('instructionSeat', seat.key); f.session.editInput('instruction', 'Inspect fixture')
  assert.equal(f.session.canPrepare('send-instruction'), false); assert.equal(f.calls.some(c => c.name === 'pods.connect'), false)
  await f.session.connectInventory(); assert.equal(f.state.env.config.instanceHome, '/fixture/native'); assert.equal(f.session.selectedPod().key, JSON.stringify([seat.rigId, seat.podId]))
  f.session.editInput('instructionSeat', seat.key); assert.equal(f.session.canPrepare('send-instruction'), true)
  assert.equal(f.session.canPrepare('start-daemon'), false)
  assert.equal(f.calls.some(c => c.name === 'setup.execute'), false)
})
test('report previews are lazy, bounded, cached per snapshot and independent of terminal destination', async () => {
  const f = fixture({ 'seat.report': input => ({ ...input, observedAt: 123, status: 'recorded', preview: 'REPORT_PREVIEW_FIXTURE', totalBytes: 1000, truncated: true, recipient: 'demo / dev.peer', recordedAt: '2026-01-01T12:00:00Z', delivery: 'indeterminate', detail: 'Native raw excerpt' }) })
  await ready(f); f.session.selectWorkspace('')
  assert.equal(f.calls.some(c => c.name === 'seat.report'), false)
  const first = await f.session.readReport(seat.key), second = await f.session.readReport(seat.key)
  assert.equal(first.status, 'recorded'); assert.equal(second.preview, 'REPORT_PREVIEW_FIXTURE')
  assert.equal(f.calls.filter(c => c.name === 'seat.report').length, 1)
  assert.equal(JSON.stringify(f.state).includes('REPORT_PREVIEW_FIXTURE'), false)
  f.session.setDiagramSource('yaml'); assert.equal((await f.session.readReport(seat.key)).status, 'unverified')
  assert.equal(f.calls.filter(c => c.name === 'seat.report').length, 1)
  f.session.setDiagramSource('inventory'); f.session.selectPod(f.state.podKey); await f.session.readReport(seat.key)
  assert.equal(f.calls.filter(c => c.name === 'seat.report').length, 2)
  assert.equal(f.calls.some(c => c.name === 'setup.execute'), false)
})
test('report preview failure and stale scope never expose a body from a different pod', async () => {
  let release
  const f = fixture({ 'seat.report': input => new Promise(resolve => { release = () => resolve({ ...input, observedAt: 123, status: 'recorded', preview: 'STALE_BODY_FIXTURE', totalBytes: 18, detail: 'Raw' }) }) })
  await ready(f); const pending = f.session.readReport(seat.key); f.session.selectPod(''); release()
  assert.equal((await pending).status, 'unverified')
  const failed = fixture({ 'seat.report': () => { throw Error('PRIVATE_FIXTURE') } }); await ready(failed)
  const result = await failed.session.readReport(seat.key); assert.equal(result.status, 'unverified'); assert.equal(JSON.stringify(result).includes('PRIVATE_FIXTURE'), false)
})
test('selected-pod relationship reads hydrate safely and never execute an operation', async () => {
  const podKey = JSON.stringify([seat.rigId, seat.podId])
  const f = fixture({ 'pods.edges': input => ({ ...input, memberKeys: [seat.key], observedAt: 123, status: 'complete', edges: [], notes: ['No same-pod relationships reported.'] }) })
  await ready(f); await f.session.refreshRelations()
  assert.equal(f.state.relations.status, 'complete'); assert.equal(f.state.relations.podKey, podKey)
  assert.deepEqual(f.calls.find(c => c.name === 'pods.edges').input, { source: 'tui', instanceKey: 'a'.repeat(64), podKey })
  assert.equal(f.calls.some(c => c.name === 'setup.execute'), false)
  f.session.selectPod(''); assert.equal(f.state.relations, null)
})
test('relationship failures stay unavailable and changed membership cannot claim a complete graph', async () => {
  const f = fixture({ 'pods.edges': () => { throw Error('PRIVATE_FIXTURE') } }); await ready(f); await f.session.refreshRelations()
  assert.equal(f.state.relations.status, 'unavailable'); assert.deepEqual(f.state.relations.edges, [])
  assert.equal(JSON.stringify(f.state.relations).includes('PRIVATE_FIXTURE'), false)
  const changed = fixture({ 'pods.edges': input => ({ ...input, memberKeys: [seat.key, 'new-member'], observedAt: 123, status: 'complete', edges: [], notes: [] }) }); await ready(changed); await changed.session.refreshRelations()
  assert.equal(changed.state.relations.status, 'partial'); assert.ok(changed.state.relations.notes.some(n => n.includes('Membership changed')))
})
test('recorded demo stop is scoped to the operation instance, not only the private data root', async () => {
  const record = { id: 'demo', kind: 'demo', instance: operationInstance(env.config) }
  const f = fixture({ 'examples.list': () => ({ examples: [record] }) }); await ready(f)
  assert.equal(f.session.canPrepare('stop-example', { exampleId: record.id }), true)
  f.state.env.config = { ...f.state.env.config, daemonPort: '17459' }; f.state.draft = { ...f.state.env.config }
  assert.equal(f.session.canPrepare('stop-example', { exampleId: record.id }), false)
  f.state.examples = [{ ...record, instance: undefined }]; assert.equal(f.session.canPrepare('stop-example', { exampleId: record.id }), false)
})
test('optional YAML preview invalidates review and locks pod actions without changing native selection', async () => {
  const f = fixture({ 'setup.prepare': () => plan({ action: 'send-instruction' }) }); await ready(f)
  f.session.editInput('instructionSeat', seat.key); f.session.editInput('instruction', 'Inspect fixture'); await f.session.prepare('send-instruction')
  assert.ok(f.state.plan); const podKey = f.state.podKey, calls = f.calls.length
  f.session.setDiagramSource('yaml'); assert.equal(f.state.plan, null); assert.equal(f.session.canPrepare('send-instruction'), false); assert.equal(f.state.podKey, podKey)
  f.session.setDiagramSource('inventory'); assert.equal(f.session.canPrepare('send-instruction'), true); assert.equal(f.calls.length, calls)
})
test('an unavailable pod inventory retains a stale prior selection without example fallback', async () => {
  let failing = false
  const f = fixture({ 'pods.list': () => { if (failing) throw new Error('Native observation unavailable'); return { connection: { matchesConfigured: true, key: 'a'.repeat(64) }, pods: podsFromSeats([seat]), seats: [seat] } } })
  await ready(f); assert.ok(f.session.selectedPod()); const previous = f.state.inventory, selected = f.state.podKey; failing = true; await f.session.refreshPods()
  assert.equal(f.state.inventory, previous); assert.equal(f.state.podKey, selected); assert.match(f.state.podError, /unavailable/)
  assert.ok(f.state.observation.seatsError); assert.equal(f.session.observationStatus().seatsStale, true); assert.equal(f.session.podConnected(), false)
  assert.equal(f.session.selectPod('made-up'), false); assert.deepEqual(f.session.podSeats(), [seat])
})
test('unsaved configuration and busy work block review, navigation and accidental rechecks', async () => {
  let finish
  const f = fixture({ 'setup.prepare': () => new Promise(resolve => { finish = resolve }) }); await ready(f)
  const preparing = f.session.prepare('install-tmux')
  assert.equal(f.state.busy, true); assert.equal(f.session.switchView('dashboard'), false)
  finish(plan({ action: 'install-tmux' })); await preparing
  f.session.editConfig('root', '/fixture/another-instance')
  assert.equal(f.state.plan, null); assert.equal(f.session.canPrepare('install-tmux'), false)
  const count = f.calls.length; await f.session.scan(); assert.equal(f.calls.length, count); assert.match(f.state.error, /Save configuration/)
})
test('disposal stops chained RPCs in scan, loadPods and confirm without repopulating state', async () => {
  let finishScan
  const f1 = fixture({ 'environment.scan': () => new Promise(resolve => { finishScan = resolve }) })
  const scanning = f1.session.scan()
  f1.session.dispose()
  finishScan(structuredClone(env))
  await scanning
  assert.deepEqual(f1.calls.map(c => c.name), ['environment.scan'])
  assert.equal(f1.state.env, null); assert.equal(f1.state.inventory, null)

  let finishExec
  const f2 = fixture({
    'setup.prepare': input => plan({ action: input.action, example: { id: 'abcdef012345', kind: 'claude' } }),
    'setup.execute': () => new Promise(resolve => { finishExec = resolve })
  })
  await ready(f2)
  await f2.session.prepare('example-claude')
  const confirming = f2.session.confirm()
  const countBeforeDispose = f2.calls.length
  f2.session.dispose()
  finishExec({ terminalId: 'term-after-dispose', visibility: 'shown' })
  await confirming
  assert.equal(f2.calls.length, countBeforeDispose, 'Must not invoke examples.list after dispose')
  assert.equal(f2.state.receipt, null); assert.equal(f2.state.task, null)
})
test('aborted hover report previews are not cached as unverified', async () => {
  let calls = 0, finishFirst
  const f = fixture({
    'seat.report': () => {
      calls++
      if (calls === 1) return new Promise(resolve => { finishFirst = resolve })
      return { instanceKey: 'a'.repeat(64), podKey: f.state.podKey, seatKey: seat.key, observedAt: Date.now(), status: 'recorded', preview: 'Recovered body', totalBytes: 14, truncated: false }
    }
  })
  await ready(f)
  const hover = new AbortController()
  const first = f.session.readReport(seat.key, hover.signal)
  hover.abort()
  finishFirst({ instanceKey: 'a'.repeat(64), podKey: f.state.podKey, seatKey: seat.key, observedAt: Date.now(), status: 'recorded', preview: 'Late body', totalBytes: 9, truncated: false })
  assert.equal((await first).status, 'unverified')
  const second = await f.session.readReport(seat.key)
  assert.equal(second.status, 'recorded'); assert.equal(second.preview, 'Recovered body'); assert.equal(calls, 2)
})
