import test from 'node:test'
import assert from 'node:assert/strict'
import { topologyClientFixture } from './topology-client-fixture.mjs'

test('Live Agent opens Pi, fx and Codex from inventory, not stale, YAML or unsupported selections', async () => {
  const f = await topologyClientFixture(), calls = []; let allowed = false
  const open = (key, opener) => calls.push([key, opener.id])
  f.piLiveAction(open, () => allowed); f.observe(); await f.flush()
  const button = f.element('topology-pi-live'); assert.equal(button.hidden, false); assert.equal(button.disabled, true)
  assert.equal(button.textContent, 'Open Live Agent'); button.fire('click'); assert.deepEqual(calls, [])
  allowed = true; f.piLiveAction(open, () => allowed); button.click()
  const pi = f.seats[0], fx = f.seats.find(seat => seat.runtime === 'fx')
  assert.deepEqual(calls, [[pi.key, button.id]])
  f.nodes.find(node => node.getAttribute('aria-label').startsWith('View downstream structure of hub hub;')).click(); await f.flush()
  f.nodes.find(node => node.getAttribute('aria-label') === `Inspect ${fx.logicalId}`).click()
  assert.equal(button.hidden, false); assert.equal(button.disabled, false)
  assert.equal(button.getAttribute('data-live-seat'), fx.key); assert.equal(button.textContent, 'Open Live Agent')
  button.click(); assert.deepEqual(calls, [[pi.key, button.id], [fx.key, button.id]])
  f.element('yaml-source').fire('input'); assert.equal(button.disabled, true); button.fire('click'); assert.equal(calls.length, 2)
  f.observe({ members: f.seats.map(s => ({ ...s, runtime: 'codex' })) }); await f.flush()
  assert.equal(button.hidden, false); assert.equal(button.disabled, false)
  const codex = button.getAttribute('data-live-seat'); button.click()
  assert.ok(f.seats.some(s => s.key === codex)); assert.deepEqual(calls.at(-1), [codex, button.id]); assert.equal(calls.length, 3)
  f.observe({ members: f.seats.map(s => ({ ...s, runtime: 'shell' })) }); await f.flush()
  assert.equal(button.hidden, true); assert.equal(button.disabled, true); button.fire('click'); assert.equal(calls.length, 3)
})
test('native topology omits the duplicate status line but flags stale observations without a redraw', async () => {
  const f = await topologyClientFixture(), notice = f.element('notice'), origin = f.element('topology-origin')
  f.observe(); await f.flush()
  assert.equal(notice.hidden, true); assert.equal(notice.textContent, '')
  assert.equal(origin.textContent, 'Observed snapshot')
  const svg = f.svg
  f.setFreshness({ seatsStale: true, relationsStale: true })
  assert.equal(origin.textContent, 'Stale / incomplete observation')
  assert.match(f.element('inventory-legend').textContent, /^Older \/ incomplete relationships/)
  assert.equal(notice.hidden, true)
  assert.equal(f.svg, svg); assert.equal(f.renderCalls.length, 1)
  f.element('yaml-source').fire('input'); f.setFreshness({ seatsStale: true })
  assert.equal(notice.hidden, false); assert.match(notice.textContent, /^Source changed/)
})
test('metadata-only refresh cannot enable export for a pending diagram render', async () => {
  const f = await topologyClientFixture(); f.observe(); await f.flush()
  const pending = f.pauseNextRender(); let timeout
  try {
    f.element('direction').value = 'TB'; f.element('direction').fire('change')
    await Promise.race([pending.started, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Direction-change render did not start')), 2000) })])
    f.observe({ stamp: 61000 }); await f.flush()
    assert.equal(f.element('export').disabled, true)
    await Promise.all(f.element('export').fire('click')); assert.equal(f.exported.length, 0)
  } finally { clearTimeout(timeout); pending.release(); await f.flush() }
  assert.equal(f.element('export').disabled, false)
})
test('Fit is the default on both axes and follows viewport changes until manual zoom is chosen', async () => {
  const f = await topologyClientFixture(); f.observe(); await f.flush()
  assert.equal(f.element('fit').getAttribute('aria-pressed'), 'true')
  f.observe({ stamp: 61000 }); await f.flush() // Saved Fit cameras still track panel size.
  f.resizeViewport(200, 120)
  assert.ok(parseFloat(f.svg.style.width) <= 152); assert.ok(parseFloat(f.svg.style.height) <= 72)
  f.element('zoom-in').click(); const manual = f.svg.style.width
  assert.equal(f.element('fit').getAttribute('aria-pressed'), 'false')
  f.resizeViewport(400, 240); assert.equal(f.svg.style.width, manual)
  f.element('fit').click(); f.resizeViewport(200, 120)
  assert.ok(parseFloat(f.svg.style.width) <= 152); assert.ok(parseFloat(f.svg.style.height) <= 72)
  assert.equal(f.element('fit').getAttribute('aria-pressed'), 'true')
})
test('a new hub subdiagram defaults to full Fit rather than a forced 80-percent scale', async () => {
  const f = await topologyClientFixture(); f.resizeViewport(200, 120); f.observe(); await f.flush()
  f.nodes.find(n => n.getAttribute('aria-label').startsWith('View downstream structure of hub hub;')).click(); await f.flush()
  assert.equal(f.element('topology-path').textContent, 'Main → hub')
  assert.ok(parseFloat(f.svg.style.width) <= 152); assert.ok(parseFloat(f.svg.style.height) <= 72)
  assert.equal(f.element('fit').getAttribute('aria-pressed'), 'true')
})

for (const [event, key] of [['click'], ['keydown', 'Enter'], ['keydown', ' ']]) {
  test(`a removed hub's old ${key ? `${event}/${JSON.stringify(key)}` : event} cannot cancel an in-flight membership refresh`, async () => {
    const f = await topologyClientFixture()
    f.observe(); await f.flush()
    const oldSvg = f.svg, oldHub = f.nodes.find(node => node.getAttribute('aria-label').startsWith('View downstream structure of hub hub;'))
    assert.ok(oldHub)
    const paused = f.pauseNextRender()
    f.observe({ members: f.seats.filter(seat => seat.logicalId !== 'hub') })
    await paused.started
    assert.equal(f.svg, oldSvg, 'The prior SVG remains visible while the refreshed diagram renders')
    const selected = f.element('agent-name').textContent
    try {
      assert.doesNotThrow(() => oldHub.fire(event, key), 'Stale activation must not project a missing hub or mutate navigation')
      assert.equal(f.element('agent-name').textContent, selected, 'Stale node details must not be selected either')
    } finally { paused.release(); await f.flush() }
    assert.notEqual(f.svg, oldSvg, 'The valid refresh render must still commit')
    assert.equal(f.nodes.length, 8); assert.equal(f.element('topology-path').textContent, 'Main')
    assert.equal(f.element('topology-main').hidden, true); assert.equal(f.element('error').hidden, true)
    assert.equal(f.element('export').disabled, false)
  })
}

test('old hub activation is rejected after an instance change even when the new graph contains the same seat key', async () => {
  const f = await topologyClientFixture()
  f.observe(); await f.flush()
  const oldSvg = f.svg, oldHub = f.nodes.find(node => node.getAttribute('aria-label').startsWith('View downstream structure of hub hub;'))
  const paused = f.pauseNextRender()
  f.observe({ instance: 'other-instance' }); await paused.started
  try { oldHub.fire('click') } finally { paused.release(); await f.flush() }
  assert.notEqual(f.svg, oldSvg); assert.equal(f.element('topology-path').textContent, 'Main')
  assert.equal(f.element('topology-main').hidden, true); assert.equal(f.renderCalls.length, 2)
})

test('a detached SVG cannot navigate after a newer redraw commits for the same model', async () => {
  const f = await topologyClientFixture()
  f.observe(); await f.flush()
  const oldHub = f.nodes.find(node => node.getAttribute('aria-label').startsWith('View downstream structure of hub hub;'))
  f.theme(); await f.flush()
  oldHub.fire('click'); await f.flush()
  assert.equal(f.element('topology-path').textContent, 'Main'); assert.equal(f.renderCalls.length, 2)
})

test('repeated activation from the previous view cannot restart a pending drill-down', async () => {
  const f = await topologyClientFixture()
  f.observe(); await f.flush()
  const oldHub = f.nodes.find(node => node.getAttribute('aria-label').startsWith('View downstream structure of hub hub;'))
  const paused = f.pauseNextRender()
  oldHub.fire('click'); await paused.started
  try { oldHub.fire('keydown', 'Enter') } finally { paused.release(); await f.flush() }
  assert.equal(f.element('topology-path').textContent, 'Main → hub'); assert.equal(f.renderCalls.length, 2)
})

test('the displayed hub remains navigable after a metadata-only refresh of the same model', async () => {
  const f = await topologyClientFixture()
  f.observe(); await f.flush()
  const oldSvg = f.svg, hub = f.nodes.find(node => node.getAttribute('aria-label').startsWith('View downstream structure of hub hub;'))
  f.observe({ status: 'partial' }); assert.equal(f.svg, oldSvg)
  hub.fire('click'); await f.flush()
  assert.equal(f.element('topology-path').textContent, 'Main → hub')
  assert.match(f.element('topology-view-summary').textContent, /Relationship observation: partial/)
  assert.equal(f.element('error').hidden, true)
})

for (const [initial, latest] of [['complete', 'partial'], ['partial', 'complete'], ['complete', 'unavailable']]) {
  test(`a pending theme redraw uses the latest ${initial} -> ${latest} metadata in both UI and export`, async () => {
    const f = await topologyClientFixture()
    f.observe({ status: initial }); await f.flush()
    const oldSvg = f.svg, paused = f.pauseNextRender()
    f.theme(); await paused.started
    try {
      f.observe({ status: latest, notes: ['Latest relationship observation'], stamp: 61000 })
      assert.equal(f.svg, oldSvg, 'The completeness-only refresh must use the no-redraw fast path')
      assert.equal(f.element('topology-view-summary').textContent.includes('Relationship observation:'), latest !== 'complete')
      assert.match(f.svg.querySelector('desc').textContent, new RegExp(`Relationship observation: ${latest}`))
    } finally { paused.release(); await f.flush() }
    assert.notEqual(f.svg, oldSvg, 'The paused redraw must complete, not just retain the fast-path SVG')
    assert.equal(f.renderCalls.length, 2, 'Metadata-only updates should not require another layout render')
    assert.equal(f.element('topology-view-summary').textContent.includes('Relationship observation:'), latest !== 'complete')
    assert.match(f.svg.querySelector('desc').textContent, new RegExp(`Relationship observation: ${latest}`))
    assert.match(f.element('warnings').textContent, /Latest relationship observation/)
    assert.match(f.element('inventory-legend').textContent, new RegExp(`· ${latest}$`))
    assert.equal(f.element('notice').hidden, true)
    assert.equal(f.element('edge-count').textContent, latest === 'unavailable' ? '—' : latest === 'partial' ? '1 / 8 observed' : '1 / 8')
    await Promise.all(f.element('export').fire('click'))
    assert.equal(f.exported.length, 1)
    assert.match(f.exported[0].data, new RegExp(`Relationship observation: ${latest}`))
    assert.equal(f.element('error').hidden, true)
  })
}
