import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readNativeJson } from '../src/native-read.mjs'
import { reportPrefix, REPORT_PREVIEW_BYTES, utf8Excerpt } from '../src/report-preview.mjs'

async function startServer(t, handler) {
  const server = http.createServer(handler)
  t.after(() => new Promise(resolve => server.close(resolve)))
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

test('readNativeJson enforces loopback HTTP, allowed routes, budget bounds and strict query contracts', () => {
  const validQueue = {
    sourceSession: 'orca-gui@external',
    destinationSession: 'leader@rig',
    compact: '1',
    sort: 'updated',
    limit: '20'
  }

  const withUserPass = new URL('http://127.0.0.1:43811')
  withUserPass.username = 'fixture'
  withUserPass.password = 'fixture'
  const withUserOnly = new URL('http://127.0.0.1:43811')
  withUserOnly.username = 'fixture'

  for (const endpoint of [
    'http://localhost:43811',
    'http://127.0.0.1',
    'http://127.0.0.2:43811',
    'http://example.com:43811',
    'https://127.0.0.1:43811',
    withUserPass.href,
    withUserOnly.href
  ]) {
    assert.throws(() => readNativeJson(endpoint, '/api/whoami', { compact: '1' }), { code: 'invalid_read' })
  }

  for (const badRoute of ['/api/transcript', '/api/whoami/extra', '/api/queue/show', '/../etc/passwd']) {
    assert.throws(() => readNativeJson('http://127.0.0.1:43811', badRoute, { compact: '1' }), { code: 'invalid_read' })
  }

  for (const badBudget of [0, -1, 1.5, Number.NaN, 1048577, '1024']) {
    assert.throws(() => readNativeJson('http://127.0.0.1:43811', '/api/whoami', { compact: '1' }, undefined, badBudget), { code: 'invalid_read' })
  }

  assert.throws(() => readNativeJson('http://127.0.0.1:43811', '/api/whoami', { compact: '0' }), /compact/)

  for (const badOutbox of [
    {},
    { senderSession: '', limit: 20 },
    { senderSession: 's'.repeat(201), limit: 20 },
    { senderSession: 'leader@rig', limit: 0 },
    { senderSession: 'leader@rig', limit: 21 },
    { senderSession: 'leader@rig', limit: 20, extra: '1' }
  ]) {
    assert.throws(() => readNativeJson('http://127.0.0.1:43811', '/api/queue/outbox/list', badOutbox), { code: 'invalid_read' })
  }

  for (const badQueue of [
    { ...validQueue, sourceSession: '.bad@external' },
    { ...validQueue, sourceSession: 'peer@internal' },
    { ...validQueue, sourceSession: 'a'.repeat(121) + '@external' },
    { ...validQueue, destinationSession: '' },
    { ...validQueue, destinationSession: 'd'.repeat(201) },
    { ...validQueue, sort: 'created' },
    { ...validQueue, limit: '21' },
    { ...validQueue, extra: '1' }
  ]) {
    assert.throws(() => readNativeJson('http://127.0.0.1:43811', '/api/queue/list', badQueue), { code: 'invalid_read' })
  }
})

test('readNativeJson refuses redirects, non-200 replies, invalid JSON, oversized payloads and aborted requests', async t => {
  let redirectedHits = 0
  const endpoint = await startServer(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const mode = url.searchParams.get('mode')
    if (mode === 'redirect') {
      res.writeHead(302, { Location: `${endpoint}/api/whoami?compact=1&mode=target` })
      res.end()
      return
    }
    if (mode === 'target') {
      redirectedHits++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ followed: true }))
      return
    }
    if (mode === 'error500') { res.writeHead(500); res.end('internal'); return }
    if (mode === 'badjson') { res.writeHead(200); res.end('{not-json'); return }
    if (mode === 'oversized') { res.writeHead(200); res.end(JSON.stringify({ payload: 'x'.repeat(200) })); return }
    if (mode === 'slow') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      const timer = setTimeout(() => res.end(JSON.stringify({ slow: true })), 5000)
      res.on('close', () => clearTimeout(timer))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, compact: url.searchParams.get('compact') }))
  })

  assert.deepEqual(await readNativeJson(endpoint, '/api/whoami', { compact: '1' }), { ok: true, compact: '1' })
  assert.deepEqual(await readNativeJson(endpoint, '/healthz', undefined), { ok: true, compact: null })

  await assert.rejects(readNativeJson(endpoint, '/api/whoami', { compact: '1', mode: 'redirect' }), /Native read unavailable/)
  assert.equal(redirectedHits, 0, 'Redirects must never be followed')

  await assert.rejects(readNativeJson(endpoint, '/api/whoami', { compact: '1', mode: 'error500' }), /Native read unavailable/)
  await assert.rejects(readNativeJson(endpoint, '/api/whoami', { compact: '1', mode: 'badjson' }), /Invalid native response/)
  await assert.rejects(readNativeJson(endpoint, '/api/whoami', { compact: '1', mode: 'oversized' }, undefined, 64), /read budget/)

  const controller = new AbortController()
  const slow = readNativeJson(endpoint, '/api/whoami', { compact: '1', mode: 'slow' }, controller.signal)
  setTimeout(() => controller.abort(new Error('cancelled by caller')), 50)
  await assert.rejects(slow)
})

test('utf8Excerpt and reportPrefix enforce bounds and slice multibyte UTF-8 without replacement characters', () => {
  for (const [body, limit] of [[null, 10], [123, 10], ['ok', 0], ['ok', -5], ['ok', 1.5], ['ok', 16385]]) {
    assert.throws(() => utf8Excerpt(body, limit), /bounded recorded text/)
  }

  // Exact boundary (no truncation) and 4-byte emoji truncation (backs up before lead byte).
  const emoji = 'a🚀b' // 1 + 4 + 1 = 6 bytes
  assert.deepEqual(utf8Excerpt(emoji, 6), { preview: 'a🚀b', previewBytes: 6, totalBytes: 6, truncated: false })
  for (const limit of [2, 3, 4]) {
    const cut = utf8Excerpt(emoji, limit)
    assert.equal(cut.preview, 'a')
    assert.equal(cut.previewBytes, 1)
    assert.equal(cut.totalBytes, 6)
    assert.equal(cut.truncated, true)
    assert.equal(cut.preview.includes('\uFFFD'), false)
  }
  assert.deepEqual(utf8Excerpt(emoji, 5), { preview: 'a🚀', previewBytes: 5, totalBytes: 6, truncated: true })

  // 2-byte and 3-byte codepoints + UTF-8 BOM preserved cleanly.
  const bomAndEuro = '\uFEFF€é' // 3 + 3 + 2 = 8 bytes
  const cutEuro = utf8Excerpt(bomAndEuro, 7)
  assert.equal(cutEuro.preview, '\uFEFF€')
  assert.equal(cutEuro.previewBytes, 6)
  assert.equal(cutEuro.truncated, true)

  const longPrefix = reportPrefix('é'.repeat(300))
  assert.equal(longPrefix.previewBytes, REPORT_PREVIEW_BYTES)
  assert.equal(longPrefix.truncated, true)
  assert.equal(longPrefix.preview.includes('\uFFFD'), false)
})
