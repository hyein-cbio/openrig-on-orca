// Browser-only synthetic bridge for the opt-in loopback preview. No request leaves this page.
;(() => {
  const pod = { key: '["demo-rig","demo-pod"]', rigId: 'demo-rig', podId: 'demo-pod', namespace: 'demo', label: 'Demo rig / demo', seatCount: 4 }
  const connection = { source: 'tui', key: 'd'.repeat(64), home: '/simulation/openrig', port: '17433', endpoint: 'http://127.0.0.1:17433', matchesConfigured: true }
  const workspace = { id: 'demo-results', name: 'Demo results', project: 'Simulation', path: '/simulation/results', hostId: 'local' }
  const config = { root: '/simulation/openrig', instanceHome: connection.home, daemonPort: connection.port, provider: 'none' }
  const snapshot = { installed: true, ready: true, stage: 'ready', tools: {}, sqlite: { status: 'ready', detail: 'Simulation only' }, providers: [] }
  const seats = ['builder', 'reviewer', 'fx-observer', 'codex-builder'].map((logicalId, i) => ({ key: JSON.stringify([pod.rigId, logicalId]),
    rigId: pod.rigId, rigName: 'Demo rig', podId: pod.podId, podNamespace: pod.namespace, logicalId, session: `${logicalId}@demo`,
    runtime: i === 3 ? 'codex' : i === 2 ? 'fx' : 'pi', status: 'running', activity: i === 0 ? 'working' : 'idle', attention: false }))
  const $ = id => document.getElementById(id)
  const inventory = () => ({ connection, pods: [pod], seats, observedAt: Date.now() })
  const batch = (id, events) => ({ id, events, omittedHistory: false, skippedRecords: 0, more: false })
  const requests = new Map()
  let follow, prepared
  const unavailable = () => { throw new Error('This action is not available in the simulation. No real request ran.') }
  window.orca = { plugin: { async request(name, input) {
    switch (name) {
      case 'environment.scan': return { config, snapshot, daemon: { status: 'reachable' }, workspaces: [workspace] }
      case 'examples.list': return { examples: [] }
      case 'pods.list': return inventory()
      case 'instance.inspect': return { ...connection, status: 'reachable' }
      case 'pods.edges': return { instanceKey: connection.key, podKey: pod.key, observedAt: Date.now(), status: 'complete', edges: [], memberKeys: seats.map(s => s.key), notes: [] }
      case 'pi-live.start': {
        const seat = seats.find(s => s.key === input.seatKey && s.session === input.session)
        if (!seat || seat.runtime !== (input.runtime || 'pi') || input.instanceKey !== connection.key || input.podKey !== pod.key) return unavailable()
        follow = { id: input.id, seat }
        if (seat.runtime === 'codex') return batch(input.id, [
          { key: 'codex-prompt', kind: 'user', text: 'Can you check the release checklist for missing verification steps?' },
          { key: 'codex-tool', kind: 'tool', title: 'exec_command', text: '', toolId: 'demo-check' },
          { key: 'codex-result', kind: 'result', title: 'Tool result', text: '', toolId: 'demo-check' },
          { key: 'codex-reply', kind: 'assistant', text: 'I’d add two checks before release: **verify the staged package** and confirm that the changelog matches the tagged version.' }
        ])
        return batch(input.id, [
          { key: 'prompt', kind: 'user', text: 'Review the quick-start guide for anything confusing.' },
          { key: 'tool', kind: 'tool', title: 'read', text: 'docs/quick-start.md', toolId: 'demo-read' },
          { key: 'tool-result', kind: 'result', title: 'read', text: 'Loaded the simulated quick-start guide.', toolId: 'demo-read' },
          { key: 'reply', kind: 'assistant', text: `**${seat.logicalId} · example transcript**\n\nThe quick-start looks good. The setup section would be clearer with one copyable command and an example result.` }
        ])
      }
      case 'pi-live.read': return follow?.id === input.id ? batch(input.id, []) : unavailable()
      case 'pi-live.stop': if (follow?.id === input.id) follow = undefined; return { stopped: true }
      case 'live-message.send': {
        const seat = seats.find(s => s.key === input.seatKey && s.session === input.session && s.runtime === 'pi')
        if (!seat || seat !== follow?.seat || input.instanceKey !== connection.key || input.podKey !== pod.key || !input.message?.trim()) return unavailable()
        const task = { id: input.requestId, destination: seat.session, registration: 'verified', state: 'pending', detail: '' }
        requests.set(task.id, task)
        return { outcome: 'attempted', task }
      }
      case 'setup.prepare': {
        const seat = seats.find(s => s.key === input.seatKey && ['pi', 'codex'].includes(s.runtime))
        if (input.action !== 'send-message' || !seat || input.workspaceId !== workspace.id || input.instanceKey !== connection.key || input.podKey !== pod.key || !input.message?.trim()) return unavailable()
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
        prepared = { id, action: 'send-message', title: `Message ${seat.logicalId}`, workspaceId: workspace.id, expires: Date.now() + 300000,
          writes: [], warnings: [], command: '(no command in simulation)',
          pod: { key: pod.key, instanceKey: connection.key, rigId: pod.rigId, namespace: pod.namespace, endpoint: connection.endpoint },
          queueTask: { id: `qitem-orca-${id}`, destination: seat.session, key: seat.key, runtime: seat.runtime, summary: input.message },
          instruction: { key: seat.key, session: seat.session, runtime: seat.runtime, text: input.message } }
        return prepared
      }
      case 'setup.execute': {
        if (!prepared || input.planId !== prepared.id || input.workspaceId !== workspace.id) return unavailable()
        const { id, destination } = prepared.queueTask
        prepared = null
        const task = { id, destination, registration: 'unverified', state: 'unknown', detail: '' }
        requests.set(id, task)
        return { terminalId: 'simulated-terminal', workspaceId: workspace.id, title: 'Demo result', task }
      }
      case 'task.check': {
        const task = requests.get(input.id)
        if (!task) return unavailable()
        const body = 'I’d add the copyable command and a short example showing the expected output.'
        const bytes = new TextEncoder().encode(body).length
        return { ...task, registration: 'verified', state: 'done', resolution: { body, bytes, totalBytes: bytes, truncated: false } }
      }
      default: return unavailable()
    }
  } } }
  document.addEventListener('DOMContentLoaded', () => {
    const badge = document.createElement('span')
    badge.className = 'declaration-badge'; badge.textContent = 'SIMULATION'
    $('pi-live-heading').after(badge)
    const initial = new URLSearchParams(location.search).get('seat') === 'codex-builder' ? seats[3] : seats[0]
    let attempts = 0
    const open = setInterval(() => {
      if (++attempts > 100) { clearInterval(open); return }
      const pods = $('dashboard-pod')
      if (pods.options.length < 2 || pods.disabled) return
      if (pods.value !== pod.key) {
        $('view-dashboard').click()
        pods.value = pod.key; pods.dispatchEvent(new Event('change'))
        return
      }
      const opener = [...document.querySelectorAll('#live-seats [data-live-seat]')].find(b => b.dataset.liveSeat === initial.key && !b.disabled)
      if (!opener) return
      clearInterval(open)
      opener.click()
    }, 100)
  }, { once: true })
})()
