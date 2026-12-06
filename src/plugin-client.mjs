import { createPluginSession, CONFIG_FIELDS } from './plugin-state.mjs'
import { EXAMPLE_STEPS } from './example-story.mjs'
import { workspaceLabel, workspaceOptions } from './workspace-labels.mjs'
import { instructionTextError } from './seat-instructions.mjs'
import { canQueueTask, canStartSeat, liveSeatRuntime, managedAgent } from './seat-tasks.mjs'
import { describeObservationTimes, watchPanelVisibility } from './refresh-loop.mjs'
import { createPiLiveController } from './pi-live-controller.ts'
import { createPiLiveView } from './pi-live-view.ts'
import { displayPodSnapshot, observeTopologySource, setReportReader, setPiLiveAction, updateObservationFreshness } from './topology-client.mjs'

const $ = id => document.getElementById(id)
const VIEWS = ['preparation', 'dashboard']
const text = (id, value) => { $(id).textContent = value ?? '' }
const show = (id, visible) => { $(id).hidden = !visible }
function element(tag, value, className) {
  const node = document.createElement(tag)
  if (value !== undefined) node.textContent = value
  if (className) node.className = className
  return node
}
function toolEntry(label, className, ...values) {
  const entry = element('div', undefined, className)
  entry.append(element('dt', label), ...values)
  return entry
}
function availability(ready, fallback, detail = '') {
  const value = element('dd', ready ? '' : detail ? `${fallback}: ${detail}` : fallback)
  if (ready) {
    const mark = element('span', '✓')
    mark.setAttribute('aria-hidden', 'true')
    value.replaceChildren(mark, element('span', 'Available', 'sr-only'))
    value.title = 'Available'
  }
  return value
}
function list(id, values) { $(id).replaceChildren(...values.map(value => element('li', String(value)))) }
function inputValue(id, value) { if ($(id).value !== String(value ?? '')) $(id).value = value ?? '' }
const choiceSignatures = new Map()
function choices(id, items, value, placeholder) {
  const select = $(id)
  const signature = JSON.stringify([placeholder, items.map(item => [item.value, item.label, item.disabled === true])])
  if (choiceSignatures.get(id) !== signature) {
    choiceSignatures.set(id, signature)
    const options = [Object.assign(document.createElement('option'), { value: '', textContent: placeholder })]
    for (const item of items) options.push(Object.assign(document.createElement('option'), { value: item.value, textContent: item.label, disabled: item.disabled === true }))
    select.replaceChildren(...options)
  }
  if (select.value !== value) select.value = value
}
const bridge = window.orca?.plugin?.request ? (name, input, options) => window.orca.plugin.request(name, input, options) : null
let ageTimer = null, disposed = false
const session = createPluginSession(bridge, render)
const liveRoot = $('pi-live'), liveView = createPiLiveView(liveRoot), liveVisible = () => session.state.autoRefresh?.visible === true
const canStartFollowing = () => !session.state.plan && (!session.state.busy || session.state.busyKind === 'read')
function liveConnection(state, pod) {
  const connection = state.inventory?.connection
  if (!state.host || state.view !== 'dashboard' || state.diagramSource !== 'inventory' || session.dirty() || !session.selectedReachable() || !connection || connection.source !== state.inventorySource || !pod || state.observation.seatsError || state.observation.missing || state.observation.identityChanged) return null
  return connection
}
function liveScope(key) {
  const pod = session.selectedPod(), connection = liveConnection(session.state, pod)
  if (!connection) return null
  const seat = session.podSeats().find(seat => seat.key === key)
  const runtime = liveSeatRuntime(seat)
  if (!runtime) return null
  return { scope: { source: connection.source, instanceKey: connection.key, podKey: pod.key, seatKey: seat.key, session: seat.session, ...(runtime === 'pi' ? {} : { runtime }) }, label: `${seat.rigName} / ${seat.logicalId} · ${seat.session}` }
}
const live = createPiLiveController(bridge, { ...liveView, status(message, restart) {
  liveView.status(message, restart)
  renderLiveComposer(session.state)
}, hide() {
  const heldFocus = liveRoot.contains(document.activeElement)
  liveView.hide()
  if (heldFocus) queueMicrotask(() => {
    const active = document.activeElement
    if (liveRoot.hidden && (!active || active === document.body || liveRoot.contains(active))) restoreLiveFocus()
  })
} }, scope => JSON.stringify(liveScope(scope.seatKey)?.scope) === JSON.stringify(scope), liveVisible, { canOpen: canStartFollowing })
const canOpenLive = key => liveVisible() && canStartFollowing() && Boolean(liveScope(key))
let liveOpener = null
const openLive = (key, button) => {
  const target = liveScope(key)
  if (target && live.open(target.scope, target.label)) { liveOpener = { button, scope: target.scope }; render(session.state); liveView.focus() }
}
function restoreLiveFocus() {
  const view = session.state.view, tab = $(`view-${view}`)
  const fallback = tab.disabled ? $(`${view}-view`) : tab
  if (tab.disabled) fallback.tabIndex = -1
  const scope = liveOpener?.scope, key = scope?.seatKey
  const sameScope = scope && JSON.stringify(liveScope(key)?.scope) === JSON.stringify(scope)
  const usable = button => button?.isConnected && button.dataset.liveSeat === key && !button.disabled && button.getClientRects().length
  const replacement = sameScope && Array.from($('live-seats').querySelectorAll('button[data-live-seat]')).find(usable)
  const target = sameScope && usable(liveOpener.button) ? liveOpener.button : replacement || fallback
  liveOpener = null; target.focus()
}
$('pi-live-close').addEventListener('click', () => {
  if (session.state.busy && session.state.busyKind !== 'read') return
  live.close(); render(session.state)
})
$('pi-live-resume').addEventListener('click', () => { if (live.resume()) liveView.focus() })
$('fx-live-preview-toggle').addEventListener('click', live.toggleTerminalPreview)
const liveMessageTarget = () => {
  const target = live.target()
  return target?.verified && liveVisible() ? target.scope : null
}
function sendLiveMessage() {
  const scope = liveMessageTarget()
  if (scope && session.canSendLiveMessage(scope)) {
    $('live-message-text').focus()
    void session.sendLiveMessage(scope)
  }
}
$('live-message-text').addEventListener('input', event => {
  const scope = liveMessageTarget()
  if (scope) session.editLiveMessage(scope, event.target.value)
  renderLiveComposer(session.state)
})
$('live-message-text').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) sendLiveMessage()
})
$('live-message-send').addEventListener('click', sendLiveMessage)
$('live-request-check').addEventListener('click', () => {
  const scope = live.target()?.scope
  if (scope) void session.checkLiveMessage(scope)
})
let renderedInventory, renderedPodKey, renderedDiagramSource, renderedRelations, renderedObservation, renderedUserReports, renderedReviewId
observeTopologySource(source => session.setDiagramSource(source))
setReportReader((key, signal) => session.readReport(key, signal))
const inputBindings = { 'instruction-text': 'instruction', 'task-recipient': 'taskSeat', 'task-summary': 'summary', 'task-body': 'body', 'team-spec': 'spec' }
for (const [id, key] of Object.entries(inputBindings)) $(id).addEventListener(id === 'task-recipient' ? 'change' : 'input', event => session.editInput(key, event.target.value))
for (const [key, label] of CONFIG_FIELDS) {
  const field = element('div'), caption = element('label', label), input = document.createElement('input')
  input.id = `config-${key}`; input.maxLength = 4096; caption.htmlFor = input.id
  input.addEventListener('input', event => session.editConfig(key, event.target.value))
  field.append(caption, input); $('plugin-paths').append(field)
}
for (const view of VIEWS) {
  const tab = $(`view-${view}`)
  tab.addEventListener('click', () => session.switchView(view))
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? VIEWS[0] : event.key === 'End' ? VIEWS.at(-1) : VIEWS[(VIEWS.indexOf(view) + (event.key === 'ArrowRight' ? 1 : VIEWS.length - 1)) % VIEWS.length]
    if (session.switchView(next)) $(`view-${next}`).focus()
  })
}
$('plugin-workspace').addEventListener('change', event => session.selectWorkspace(event.target.value))
$('plugin-provider').addEventListener('change', event => session.editConfig('provider', event.target.value))
$('startup-risk').addEventListener('change', event => session.acknowledge(event.target.checked))
for (const button of document.querySelectorAll('[data-operation]')) button.addEventListener('click', async () => {
  const action = button.dataset.operation
  await session.prepare(action, button.dataset.consoleSource ? { consoleSource: button.dataset.consoleSource } : {})
  if (action === 'send-message' && session.state.plan?.action === action) $('review-title').focus()
})
$('scan-environment').addEventListener('click', session.scan)
$('save-provider').addEventListener('click', session.save)
$('save-paths').addEventListener('click', session.save)
$('change-instance').addEventListener('click', () => { if (session.switchView('preparation')) ($('pod-instance-source').disabled ? $('view-preparation') : $('pod-instance-source')).focus() })
$('check-instance').addEventListener('click', () => session.refreshPods())
$('tui-start-port').addEventListener('input', event => session.editTuiPort(event.target.value))
const openSelectedTui = () => { const c = session.state.inventory?.connection; if (c) void session.prepare('console', { consoleSource: c.source, instanceKey: c.key }) }
for (const id of ['open-selected-tui', 'open-observed-tui']) $(id).addEventListener('click', openSelectedTui)
$('refresh-pods').addEventListener('click', () => session.refreshPods())
$('auto-refresh').addEventListener('change', event => session.setAutoRefresh(event.target.checked))
$('dashboard-pod').addEventListener('change', event => { if (session.selectPod(event.target.value)) void session.refreshRelations() })
$('pod-instance-source').addEventListener('change', event => { void session.selectInventorySource(event.target.value) })
$('connect-pod-instance').addEventListener('click', session.connectInventory)
$('seat-message-close').addEventListener('click', () => {
  const key = session.state.input.instructionSeat
  if (!session.selectMessageSeat('')) return
  const opener = Array.from($('live-seats').querySelectorAll('[data-message-seat]')).find(b => b.dataset.messageSeat === key && !b.disabled)
  ;(opener || $('view-dashboard')).focus()
})
$('reporting-seat').addEventListener('change', event => session.selectReportingSeat(event.target.value))
$('user-report-sources').addEventListener('input', event => session.editRequestSources(event.target.value))
$('load-user-reports').addEventListener('click', session.loadUserReports)
// Keep the map ahead of the optional YAML editor in the embedded Dashboard.
$('topology-stage').after($('yaml-tools'))
$('restore-pod-diagram').addEventListener('click', () => { $('yaml-tools').open = false; session.setDiagramSource('inventory') })
$('refresh-examples').addEventListener('click', session.refreshSeats)
$('confirm-operation').addEventListener('click', session.confirm)
$('cancel-operation').addEventListener('click', () => {
  const wasMessage = session.state.plan?.action === 'send-message'
  session.cancel()
  if (wasMessage && !$('seat-message').hidden && !$('instruction-text').disabled) $('instruction-text').focus()
})
$('reveal-terminal').addEventListener('click', session.reveal)
$('check-task').addEventListener('click', session.checkTask)
$('example-previous').addEventListener('click', () => session.step(-1))
$('example-next').addEventListener('click', () => session.step(1))
$('example-restart').addEventListener('click', () => session.step(-EXAMPLE_STEPS.length))
$('review-source').addEventListener('click', event => {
  if (window.orca?.shell?.openExternal) { event.preventDefault(); void window.orca.shell.openExternal(event.currentTarget.href).catch(() => {}) }
})
function actionButton(label, action, extra) {
  const button = element('button', label); button.type = 'button'; button.dataset.operation = action; Object.assign(button.dataset, extra || {}); button.disabled = !session.canPrepare(action, extra)
  button.addEventListener('click', () => session.prepare(action, extra)); return button
}
function renderSeatStarts(state) {
  const pod = session.selectedPod(), rows = session.podSeats(), candidates = rows.filter(canStartSeat)
  show('pod-start-controls', Boolean(pod && !state.plan))
  if (!pod) { $('seat-start-list').replaceChildren(); return }
  text('seat-start-heading', `Start seats · ${pod.label}`)
  const reasons = []
  if (!state.host) reasons.push('Read-only preview.')
  if (state.diagramSource !== 'inventory') reasons.push('Exit YAML preview first.')
  if (session.dirty()) reasons.push('Save configuration first.')
  if (state.observation.seatsError || state.observation.missing) reasons.push('Refresh pods first.')
  const mismatch = !state.inventory.connection.matchesConfigured
  if (mismatch) reasons.push('Connect this instance below.')
  if (!state.workspaceId) reasons.push('Choose an output workspace below.')
  if (!state.env?.snapshot.installed) reasons.push('Verify Node, OpenRig, tmux and SQLite first.')
  if (state.busy || state.autoRefresh?.inFlight) reasons.push('Wait for the current operation or observation.')
  text('seat-start-status', [`${candidates.length} eligible`, reasons[0]].filter(Boolean).join(' · '))
  const list = $('seat-start-list'), active = document.activeElement
  const startSeatToRefocus = list.contains(active) ? active.dataset?.seatKey : null
  let replacement
  list.replaceChildren(...rows.map(seat => {
    const row = element('div', undefined, 'seat-start-row')
    row.append(element('strong', seat.logicalId), element('small', `${seat.status} · ${seat.runtime}`))
    if (canStartSeat(seat)) {
      const start = actionButton(`Review start · ${seat.logicalId}`, 'launch-seat', { seatKey: seat.key })
      start.classList.add('primary'); start.dataset.seatKey = seat.key; row.append(start)
      if (seat.key === startSeatToRefocus && !start.disabled) replacement = start
    } else row.append(element('small', !managedAgent(seat) ? 'Start unavailable.' : seat.attention || seat.lifecycle === 'attention_required' ? 'Needs attention; check the TUI.' : seat.status === 'running' || seat.lifecycle === 'running' ? 'Already running.' : 'Cannot start in this state.'))
    return row
  }))
  if (startSeatToRefocus) (replacement || $('view-dashboard')).focus({ preventScroll: true })
}
function renderSeats(state) {
  const pod = session.selectedPod(), rows = session.podSeats(), liveAvailable = Boolean(liveVisible() && canStartFollowing() && liveConnection(state, pod))
  text('selected-pod-heading', pod ? `Seats · ${pod.label}` : 'Seats')
  const list = $('live-seats'), active = document.activeElement
  const liveSeatToRefocus = list.contains(active) ? active.dataset?.liveSeat : null
  const messageSeatToRefocus = list.contains(active) ? active.dataset?.messageSeat : null
  const restoreFocus = replacement => { if (liveSeatToRefocus || messageSeatToRefocus) (replacement || $('view-dashboard')).focus({ preventScroll: true }) }
  if (!pod || !rows.length) {
    list.replaceChildren(element('p', !pod ? 'Choose a pod to view seats.' : 'No seats observed.'))
    restoreFocus(); return
  }
  let replacement
  list.replaceChildren(...rows.map(seat => {
    const card = element('article', undefined, 'seat-card')
    card.append(element('h3', `${seat.rigName} / ${seat.logicalId}`), element('p', `Status: ${seat.status}${seat.attention ? ' · needs attention' : ''}`, 'seat-lifecycle'), element('p', `Activity: ${seat.activity} · Runtime: ${seat.runtime}`, 'seat-activity'), element('code', seat.session || 'No session yet'))
    if (['pi', 'fx', 'codex'].includes(seat.runtime)) {
      const button = element('button', 'Open Live Agent'); button.type = 'button'; button.dataset.liveSeat = seat.key; button.disabled = !liveAvailable || !liveSeatRuntime(seat)
      button.addEventListener('click', () => openLive(seat.key, button))
      if (seat.key === liveSeatToRefocus && !button.disabled) replacement = button
      card.append(button)
    }
    if (canQueueTask(seat)) {
      const button = element('button', 'Message'); button.type = 'button'; button.dataset.messageSeat = seat.key
      button.disabled = !session.canSelectMessageSeat(seat.key)
      button.setAttribute('aria-label', `Message ${seat.logicalId}`)
      button.setAttribute('aria-controls', 'seat-message')
      button.setAttribute('aria-expanded', String(state.input.instructionSeat === seat.key && !state.plan))
      button.addEventListener('click', () => { if (session.selectMessageSeat(seat.key)) $('instruction-text').focus() })
      if (seat.key === messageSeatToRefocus && !button.disabled) replacement = button
      card.append(button)
    }
    return card
  }))
  restoreFocus(replacement)
}
function renderUserReports(state) {
  const pod = session.selectedPod(), reporting = session.reportingSeats().find(s => s.key === state.reportSeatKey), data = state.userReports
  choices('reporting-seat', session.reportingSeats().map(s => ({ value: s.key, label: `${s.rigName} / ${s.logicalId} · ${s.runtime}` })), state.reportSeatKey, 'Choose a reporting seat')
  $('reporting-seat').disabled = state.busy || !state.host || !pod
  inputValue('user-report-sources', state.requestSourceText); $('user-report-sources').disabled = state.busy || !state.host
  $('load-user-reports').disabled = state.busy || !state.host || session.dirty() || !reporting?.session || state.diagramSource !== 'inventory' || Boolean(state.observation.seatsError)
  text('user-report-context', pod ? `${pod.rigName}${reporting && !state.reportSeatPinned ? ' · suggested seat; confirm before loading' : ''}` : '')
  displayUserReportSnapshot(data, state.userReportError)
}
function displayUserReportSnapshot(data, error = '') {
  text('user-report-error', error); show('user-report-error', Boolean(error))
  text('user-report-status', data ? `${data.reports.length} reports · ${error ? 'older snapshot' : data.status} · read ${new Date(data.observedAt).toLocaleString()}` : '')
  list('user-report-notes', data?.notes || [])
  if (renderedUserReports === data) return
  renderedUserReports = data
  if (!data?.reports.length) {
    $('user-report-list').replaceChildren()
    return
  }
  $('user-report-list').replaceChildren(...data.reports.map(report => {
    const card = element('article', undefined, 'seat-card'), detail = element('details'), caption = element('summary', `Full reply · ${report.bodyBytes} / ${report.totalBytes} bytes${report.truncated ? ' · truncated' : ''}`)
    card.append(element('h3', `${report.title}${report.titleTruncated ? '…' : ''}`), element('p', `${report.source} → ${data.reportingSeat} · ${report.state} · updated ${new Date(report.updatedAt).toLocaleString()}`), element('code', report.id), element('p', report.preview, 'report-preview'))
    detail.append(caption, element('pre', report.body)); card.append(detail)
    return card
  }))
}
function renderSeatMessage(recipient, state) {
  show('seat-message', Boolean(recipient && !state.plan))
  if (!recipient || state.plan) return
  text('seat-message-target', `Message ${recipient.logicalId}`)
  $('seat-message-close').disabled = state.busy
  const issue = state.busy || state.autoRefresh?.inFlight ? 'Checking…'
    : !session.podConnected() || !canQueueTask(recipient) ? 'Refresh the selected seat or reconnect the instance.'
    : !state.workspaceId ? 'Choose an output workspace.'
    : !state.env?.snapshot.installed ? 'Check the environment in Preparation.'
    : state.input.instruction ? instructionTextError(state.input.instruction) || '' : ''
  text('message-send-status', issue)
}
function renderExamples(state) {
  const step = EXAMPLE_STEPS[state.step]
  text('example-step-count', `Step ${state.step + 1} of ${EXAMPLE_STEPS.length}`); text('example-step-title', step.title); text('example-speaker', step.speaker); text('example-step-text', step.text)
  $('example-previous').disabled = state.busy || state.step === 0; $('example-next').disabled = state.busy || state.step === EXAMPLE_STEPS.length - 1; $('example-restart').disabled = state.busy
  if (!state.examples.length) { $('example-records').replaceChildren(element('p', 'No examples yet.')); return }
  $('example-records').replaceChildren(...state.examples.map(record => {
    const card = element('article', undefined, 'seat-card')
    card.append(element('h3', record.kind === 'demo' ? 'Terminal demo · simulation only' : `${record.kind} · real-agent template`), element('code', record.specPath))
    card.append(actionButton(record.kind === 'demo' ? 'Prepare stop demo' : 'Preview real team launch', record.kind === 'demo' ? 'stop-example' : 'launch-example', { exampleId: record.id }))
    for (const seat of (state.seats || []).filter(s => s.rigName === record.rigName)) card.append(element('p', `${seat.logicalId} · ${seat.status}`))
    return card
  }))
}
function renderLiveComposer(state) {
  const target = live.target(), scope = target?.scope, verified = Boolean(liveMessageTarget())
  const showInput = Boolean(target && (!scope.runtime || scope.runtime === 'pi') && !state.plan)
  show('live-message-controls', showInput)
  $('pi-live-close').disabled = state.busy && state.busyKind !== 'read'
  if (!showInput) return
  const recipient = session.liveMessageRecipient(scope), draft = session.liveMessageText(scope)
  const field = $('live-message-text'), latest = session.liveMessageStatus(scope)
  inputValue('live-message-text', draft)
  const label = recipient ? `Message ${recipient.logicalId}` : 'Message this seat'
  if ($('live-message-label').textContent !== label) text('live-message-label', label)
  const issue = session.liveMessageError(scope) || (verified && !state.inventory?.connection.matchesConfigured ? 'Connect this instance to send.'
    : verified && !recipient ? 'This seat can’t receive messages right now.'
    : verified && !state.env?.snapshot.installed ? 'Check the environment in Preparation.'
    : draft ? instructionTextError(draft) || '' : '')
  if ($('live-message-status').textContent !== issue) text('live-message-status', issue)
  field.disabled = !recipient || !verified
  field.readOnly = state.busy
  $('live-message-send').disabled = !verified || !session.canSendLiveMessage(scope)
  show('live-message-result', Boolean(latest))
  if (!latest) return
  const { task, phase } = latest
  if ($('live-request-message').textContent !== latest.message) text('live-request-message', latest.message)
  const labels = { pending: 'Queued', 'in-progress': 'In progress', done: 'Done', blocked: 'Blocked', failed: 'Failed', denied: 'Denied', canceled: 'Canceled', 'handed-off': 'Handed off' }
  const status = phase === 'sending' ? 'Sending…' : phase === 'checking' ? 'Checking…' : task.registration === 'verified' ? labels[task.state] || 'Registered' : 'Status unknown'
  if ($('live-request-state').textContent !== status) text('live-request-state', status)
  $('live-request-check').textContent = task.registration === 'verified' ? 'Refresh status' : 'Check status'
  show('live-request-check', task.registration !== 'verified' || !['done', 'denied', 'canceled', 'handed-off'].includes(task.state))
  $('live-request-check').disabled = state.busy || session.dirty() || !session.podConnected()
  show('live-request-reply', Boolean(task.resolution))
  const reply = task.resolution?.body || ''
  if ($('live-request-reply-body').textContent !== reply) text('live-request-reply-body', reply)
  text('live-request-reply-label', task.resolution?.truncated ? 'Reply (truncated)' : 'Reply')
}
function renderReview(state) {
  const plan = state.plan
  show('plugin-review', Boolean(plan)); show('preparation-actions', !plan); show('dashboard-actions', !plan && Boolean(session.selectedPod()))
  if (!plan) { renderedReviewId = null; return }
  if (renderedReviewId !== plan.id) { $('review-effects').open = !plan.instruction; renderedReviewId = plan.id }
  text('review-title', plan.instruction ? 'Review message' : `Review · ${plan.title}`)
  text('review-intro', plan.instruction ? 'Valid for 5 minutes.' : `Nothing has run yet.${plan.launchReview ? ' A private frozen bundle was created for this review.' : ''} Single use; expires in 5 minutes.`)
  text('review-essential', plan.instruction ? `${plan.queueTask ? 'Creates a Native queue request. ' : ''}Sending may invoke a model and allow file edits.` : ''); show('review-essential', Boolean(plan.instruction))
  $('confirm-operation').textContent = plan.instruction ? 'Send message' : 'Confirm and open in Orca terminal'
  const target = state.env?.workspaces.find(w => w.id === plan.workspaceId)
  text('review-instance-detail', `${plan.pod ? `OpenRig pod: ${plan.pod.namespace || plan.pod.podId || '[unassigned]'} · rig ID ${plan.pod.rigId}\nInstance: ${plan.pod.endpoint}\n` : ''}Result terminal destination: ${workspaceLabel(target)} · ${target?.path || 'unavailable'}`)
  text('review-workspace', plan.instruction ? `${plan.pod ? `${plan.pod.namespace || plan.pod.podId || 'pod'} · ${plan.pod.endpoint}\n` : ''}Result: ${workspaceLabel(target)}` : $('review-instance-detail').textContent)
  let source
  try { source = new URL(plan.source); if (source.protocol !== 'https:') source = null } catch { source = null }
  show('review-source', Boolean(source)); if (source) $('review-source').href = source.href
  list('review-writes', plan.writes); list('review-warnings', plan.warnings); text('review-command', plan.command)
  text('review-declarations', plan.launchReview ? JSON.stringify(plan.launchReview.display, null, 2) : '')
  show('review-declarations', Boolean(plan.launchReview))
  show('review-response', Boolean(plan.instruction?.completion)); text('review-response-instructions', plan.instruction?.completion || '')
  let recipient = '', content = ''
  if (plan.daemon) { const d = plan.daemon; recipient = `Instance: ${d.source === 'tui' ? 'Default local TUI' : 'Plugin-configured'} · 127.0.0.1:${d.port}\nOpenRig home: ${d.home}\nDatabase: ${d.database}\nCLI: ${d.cli} · version ${d.version}\nNode: ${d.node}\nNo kernel or agent startup. Plugin operation routing stays unchanged.` }
  if (plan.console) { const c = plan.console; recipient = `TUI instance: ${c.source} · ${c.endpoint}\nOpenRig home: ${c.home}\nCLI: ${c.cli} · version ${c.version}\nNode: ${c.node}\nPrivate view socket directory: ${plan.consoleRuntime}\nView only: no daemon, kernel or agent startup is requested.` }
  if (plan.instruction) { recipient = `Agent: ${plan.instruction.session} · ${plan.instruction.runtime}`; content = plan.instruction.text }
  if (plan.seatLaunch) { const seat = plan.seatLaunch; recipient = `Registered seat: ${seat.rigId} / ${seat.logicalId}\nRuntime: ${seat.runtime}\nModel: ${seat.model || 'UNVERIFIED native selection'}\nCwd: ${seat.cwd || 'UNVERIFIED native seat cwd'}` }
  if (plan.queueTask) { const task = plan.queueTask; recipient = `Request ID: ${task.id}\nSource: orca-gui@external\nDestination: ${task.destination}\nTitle: ${task.summary}`; content = plan.instruction ? plan.instruction.text : task.body }
  text('review-target', recipient); text('review-content', content); show('review-target', Boolean(recipient)); show('review-content', Boolean(content))
  show('startup-consent', Boolean(plan.seatLaunch)); $('startup-risk').checked = state.startupRisk; $('startup-risk').disabled = state.busy
  $('confirm-operation').disabled = state.busy || session.dirty() || Boolean(plan.seatLaunch && !state.startupRisk)
  $('cancel-operation').disabled = state.busy
}
function renderObservationStatus(state) {
  const current = session.observationStatus(), auto = state.autoRefresh, stamp = value => value ? new Date(value).toLocaleString() : 'No successful read'
  $('auto-refresh').checked = auto.enabled; $('auto-refresh').disabled = !state.host
  text('auto-refresh-status', !auto.enabled ? '' : auto.inFlight ? 'Refreshing…' : auto.paused ? `Paused · ${auto.paused}` : `Next read: ${stamp(auto.nextAt)}${auto.failures ? ` · ${2 ** auto.failures}-minute backoff` : ''}`)
  const times = $('observation-times'), age = state.podKey ? describeObservationTimes(current.seatsAt, current.relationsAt) : { text: '', title: '' }
  if (times.textContent !== age.text) times.textContent = age.text
  times.hidden = !state.podKey
  if (!age.title) times.removeAttribute('title')
  else if (times.getAttribute('title') !== age.title) times.setAttribute('title', age.title)
  const stale = Boolean(state.podKey && (current.seatsStale || current.relationsStale))
  show('observation-stale', stale)
  text('observation-stale', `${current.seatsStale ? 'Seats are stale/unverified. ' : ''}${current.relationsStale ? 'Relationships are stale/incomplete. ' : ''}${current.seatsError || current.relationsError || 'Older than one minute.'}`)
  if (state.diagramSource === 'inventory') updateObservationFreshness(current)
}
function render(state) {
  const env = state.env, snapshot = env?.snapshot, dirty = session.dirty(), waiting = state.busy, hosted = state.host
  for (const view of VIEWS) {
    const selected = state.view === view, tab = $(`view-${view}`)
    tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1; tab.disabled = waiting && state.busyKind !== 'read'
    show(`${view}-view`, selected)
    show(`${view}-context-bar`, selected)
  }
  show('plugin-preview', !hosted); show('plugin-progress', waiting && state.busyKind !== 'live-send')
  for (const [id, message] of [['plugin-error', state.error], ['plugin-notice', state.notice], ['plugin-warning', state.warning]]) { text(id, message); show(id, Boolean(message)) }
  show('plugin-dirty', dirty)
  const recipient = state.view === 'dashboard' ? session.podSeats().find(s => s.key === state.input.instructionSeat) : null
  const messageDestination = recipient && !state.plan
  const destination = $('workspace-destination-control'), destinationHost = $(state.view === 'dashboard' ? messageDestination ? 'seat-message-destination' : session.selectedPod() ? 'seat-start-destination' : 'dashboard-destination' : 'preparation-destination')
  show('dashboard-terminal-destination', !session.selectedPod())
  if (destination.parentElement !== destinationHost) destinationHost.append(destination)
  text('plugin-workspace-label', messageDestination ? 'Workspace for send result (required)' : 'Output workspace')
  choices('plugin-workspace', workspaceOptions(env?.workspaces || []), state.workspaceId, 'Choose a workspace'); $('plugin-workspace').disabled = waiting || !env
  choices('dashboard-pod', (state.inventory?.pods || []).map(pod => ({ value: pod.key, label: `${pod.label} · ${pod.seatCount} seats` })), state.podKey, state.inventory ? 'Choose an actual OpenRig rig / pod' : 'No verified native pod inventory')
  $('dashboard-pod').disabled = waiting || !state.inventory || dirty
  $('refresh-pods').disabled = !hosted || waiting || dirty || !env
  inputValue('pod-instance-source', state.inventorySource); $('pod-instance-source').disabled = !hosted || waiting || dirty || !env
  text('pod-error', state.podError); show('pod-error', Boolean(state.podError))
  const connection = state.inventory?.connection, instance = state.daemonTarget
  const needsPort = state.inventorySource === 'tui' && state.tuiPortEditable
  const portEdited = session.tuiPortNeedsCheck(), reachable = session.selectedReachable()
  const canOpenTui = Boolean(connection && session.canPrepare('console', { consoleSource: connection.source, instanceKey: connection.key }))
  $('open-selected-tui').disabled = !canOpenTui || state.view !== 'preparation'
  $('open-observed-tui').disabled = !canOpenTui || state.view !== 'dashboard'
  const tuiStatus = !hosted ? 'Open this panel inside Orca.' : waiting || state.autoRefresh?.inFlight ? 'Wait for the current operation or observation.' : dirty ? 'Save configuration first.' : !snapshot?.installed ? 'Verify Node, OpenRig, tmux and SQLite first.' : !reachable ? 'Check that the instance is reachable first.' : !state.workspaceId ? 'Choose a local Orca workspace for the TUI terminal.' : ''
  text('open-tui-status', hosted && !canOpenTui ? tuiStatus : '')
  $('change-instance').disabled = waiting && state.busyKind !== 'read'
  text('pod-observation', state.inventory ? `${state.inventory.pods.length} pods · checked ${new Date(state.inventory.observedAt).toLocaleString()}` : '')
  show('pod-connect-review', Boolean(connection && !connection.matchesConfigured)); $('connect-pod-instance').disabled = waiting || dirty || !hosted || !connection
  show('declaration-mode-note', state.diagramSource === 'yaml')
  const observationKey = JSON.stringify([state.inventory?.observedAt, state.relations?.observedAt, state.observation])
  if (state.diagramSource === 'inventory' && (renderedInventory !== state.inventory || renderedPodKey !== state.podKey || renderedDiagramSource !== state.diagramSource || renderedRelations !== state.relations || renderedObservation !== observationKey)) { renderedInventory = state.inventory; renderedPodKey = state.podKey; renderedDiagramSource = state.diagramSource; renderedRelations = state.relations; renderedObservation = observationKey; displayPodSnapshot(session.selectedPod(), session.podSeats(), state.inventory?.observedAt, state.relations, session.observationStatus(), connection?.key) }
  renderedDiagramSource = state.diagramSource
  renderObservationStatus(state)
  show('user-report-panel', Boolean(session.selectedPod()))
  text('environment-stage', snapshot ? snapshot.stage.replaceAll('-', ' ') : hosted && waiting ? 'Checking environment…' : 'Environment not checked')
  $('environment-tools').replaceChildren(...(snapshot ? [
    toolEntry('Node', 'tool-path', element('dd', snapshot.tools.node || 'Compatible runtime needed')),
    toolEntry('OpenRig', 'tool-path', element('dd', snapshot.tools.rig ? `${snapshot.rigVersion || 'Version unverified'} · ${snapshot.tools.rig}` : 'Not found')),
    toolEntry('tmux', 'tool-check', availability(snapshot.tmuxVersion != null, 'Unavailable')),
    toolEntry('SQLite', 'tool-check', availability(snapshot.sqlite.status === 'ready', snapshot.sqlite.status === 'unverified' ? 'Unverified' : 'Unavailable', snapshot.sqlite.detail))
  ] : []))
  $('scan-environment').disabled = !hosted || waiting || dirty || Boolean(state.plan)
  for (const [key] of CONFIG_FIELDS) { inputValue(`config-${key}`, state.draft?.[key]); $(`config-${key}`).disabled = !state.draft || waiting }
  inputValue('plugin-provider', state.draft?.provider || 'none'); $('plugin-provider').disabled = !state.draft || waiting
  $('save-provider').disabled = $('save-paths').disabled = !hosted || waiting || !dirty
  show('claude-actions', ['claude', 'both'].includes(state.draft?.provider)); show('codex-actions', ['codex', 'both'].includes(state.draft?.provider))
  text('provider-status', snapshot?.providers.map(p => `${p.provider}: ${p.status}`).join(' · ') || '')
  const selectedLabel = state.inventorySource === 'tui' ? 'Default local TUI' : 'Plugin-configured instance'
  const location = reachable ? connection : instance
  const address = session.tuiPortDraftChanged() ? '' : location?.port
  const locationText = location ? [location.home, address && `127.0.0.1:${address}`].filter(Boolean).join(' · ') : 'Unverified address'
  text('selected-instance', locationText)
  text('pod-connection', `${selectedLabel} · ${locationText}${reachable ? ' · Reachable' : ' · No current inventory'}`)
  show('tui-port-control', needsPort); inputValue('tui-start-port', state.tuiPort); $('tui-start-port').disabled = waiting || dirty
  text('daemon-state', reachable ? 'Reachable.' : state.daemonCheckError || (portEdited ? 'Port not verified. Check the instance again.' : instance?.detail || 'Not checked.'))
  text('daemon-start-status', hosted ? [session.daemonStartReason(), reachable && instance?.startPrerequisite].filter(Boolean).join(' ') : '')
  $('check-instance').disabled = !hosted || waiting || dirty || !env
  text('configured-instance', env ? `Plugin operation routing: ${env.config.instanceHome || `${env.config.root}/instance`} · http://127.0.0.1:${env.config.daemonPort}\nCLI: ${snapshot?.tools.rig || 'unavailable'} · ${snapshot?.rigVersion || 'unverified version'}` : '')
  $('refresh-examples').disabled = !hosted || waiting || dirty || !snapshot?.installed
  choices('task-recipient', session.podSeats().map(s => ({ value: s.key, label: `${s.rigName} / ${s.logicalId} · ${s.runtime}`, disabled: !canQueueTask(s) })), state.input.taskSeat, 'Choose one existing running agent')
  for (const [id, key] of Object.entries(inputBindings)) { if (!id.endsWith('recipient')) inputValue(id, state.input[key]); $(id).disabled = waiting || dirty || !hosted }
  for (const button of document.querySelectorAll('[data-operation]')) button.disabled = !session.canPrepare(button.dataset.operation, button.dataset)
  live.sync(); setPiLiveAction(openLive, canOpenLive)
  $('pi-live-resume').disabled = !canStartFollowing()
  renderSeatStarts(state); renderSeats(state); renderUserReports(state); renderSeatMessage(recipient, state); renderExamples(state); renderReview(state); renderLiveComposer(state)
  show('plugin-receipt', Boolean(state.receipt && !state.plan))
  if (state.receipt) {
    const receipt = state.receipt
    text('receipt-summary', `${receipt.title || 'Result'} · ${receipt.workspaceName || receipt.workspaceId || 'workspace'} · ${receipt.terminalId}${receipt.visibility === 'shown' ? '' : `\n${receipt.visibilityDetail || 'Terminal tab not verified.'}`}`)
    text('receipt-warning', receipt.warning || '')
    text('receipt-recovery', receipt.recoveryCommand || ''); show('receipt-recovery', Boolean(receipt.recoveryCommand))
  }
  $('reveal-terminal').disabled = waiting || !hosted
  show('plugin-task', Boolean(state.task && !state.plan))
  if (state.task) { text('task-id', state.task.id); text('task-state', `Destination: ${state.task.destination} · Registration: ${state.task.registration} · Recorded state: ${state.task.state}`); text('task-detail', state.task.detail) }
  const reply = state.task?.registration === 'verified' ? state.task.resolution : null
  show('task-resolution-card', Boolean(reply)); text('task-resolution', reply?.body || ''); text('task-resolution-meta', reply ? `Reply · ${reply.bytes} / ${reply.totalBytes} bytes${reply.truncated ? ' · truncated' : ''}` : '')
  $('check-task').disabled = waiting || dirty || !hosted
  syncAgeClock()
}
// Keep focused controls below both pinned rows, including when the status wraps.
const barSize = new ResizeObserver(([entry]) => {
  document.documentElement.style.setProperty('--panel-bar-height', `${entry.target.getBoundingClientRect().height}px`)
})
barSize.observe(document.querySelector('.panel-bar'))
render(session.state)
function syncAgeClock(refresh = false) {
  if (ageTimer !== null) { clearTimeout(ageTimer); ageTimer = null }
  if (disposed || !session.state.autoRefresh.visible || session.state.view !== 'dashboard') return
  if (refresh) renderObservationStatus(session.state)
  ageTimer = setTimeout(() => syncAgeClock(true), 15000) // Labels only; never a worker request or DAG redraw.
}
const visibility = watchPanelVisibility({ document, window, IntersectionObserver: window.IntersectionObserver, changed: (visible, known) => session.setPanelVisibility(visible, known) })
window.addEventListener('pagehide', () => { if (ageTimer !== null) clearTimeout(ageTimer); ageTimer = null })
window.addEventListener('beforeunload', () => { disposed = true; barSize.disconnect(); live.close(); liveView.dispose(); visibility.dispose(); session.dispose(); if (ageTimer !== null) clearTimeout(ageTimer) })
if (bridge) void session.scan()
export { watchPanelVisibility, displayUserReportSnapshot }
