import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { downloadIntelArtifact, installIntelOrca } from '../ci/intel/bootstrap-orca.mjs'
import { ORCA_INTEL } from '../ci/intel/settings.mjs'

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'intel-bootstrap-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, dmg: path.join(directory, 'orca.dmg') }
}

test('a stalled Intel DMG body times out, removes its partial bytes and retries from byte zero', async t => {
  const { dmg } = await fixture(t), notices = [], waits = [], complete = 'complete fixture DMG'
  let attempts = 0
  const result = await downloadIntelArtifact(dmg, {
    timeoutMs: 250, wait: async ms => { waits.push(ms); await assert.rejects(lstat(dmg), { code: 'ENOENT' }) },
    onRetry: message => notices.push(message),
    fetcher: async (url, { signal }) => {
      assert.equal(url, ORCA_INTEL.url)
      assert.equal(signal.aborted, false)
      if (++attempts > 1) return new Response(complete)
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('partial')) } }))
    }
  })
  assert.equal(attempts, 2)
  assert.deepEqual(waits, [2000])
  assert.match(notices[0], /attempt 1\/2: timed out .*received 7 bytes/)
  assert.deepEqual(result, { sha256: createHash('sha256').update(complete).digest('hex'), bytes: Buffer.byteLength(complete), attempts: 2 })
  assert.equal(await readFile(dmg, 'utf8'), complete)
})

test('Intel download retries a transient server failure once and stops on a second failure', async t => {
  const { dmg } = await fixture(t), notices = []
  let attempts = 0
  await assert.rejects(downloadIntelArtifact(dmg, {
    wait: async () => {}, onRetry: message => notices.push(message),
    fetcher: async () => { attempts++; return new Response('upstream unusable', { status: 503 }) }
  }), /attempt 2\/2: HTTP 503; received 0 bytes/)
  assert.equal(attempts, 2)
  assert.equal(notices.length, 1)
  await assert.rejects(lstat(dmg), { code: 'ENOENT' })
})

test('Intel network error diagnostics omit transport details that could contain signed URLs', async t => {
  const { dmg } = await fixture(t), notices = []
  let attempts = 0
  const result = await downloadIntelArtifact(dmg, {
    wait: async () => {}, onRetry: message => notices.push(message),
    fetcher: async () => {
      if (++attempts === 1) throw new TypeError('redacted transport detail', { cause: Object.assign(new Error('private redirect'), { code: 'ECONNRESET' }) })
      return new Response('successful fixture')
    }
  })
  assert.equal(result.attempts, 2)
  assert.deepEqual(notices, ['Intel Orca DMG download attempt 1/2: transfer lost (ECONNRESET); received 0 bytes'])
})

test('Intel download does not retry a missing asset, local write refusal or checksum mismatch', async t => {
  const { directory, dmg } = await fixture(t)
  const wait = async () => assert.fail('unexpected retry')
  await assert.rejects(downloadIntelArtifact(dmg, { wait, fetcher: async () => new Response('missing', { status: 404 }) }), /attempt 1\/2: HTTP 404/)
  await writeFile(dmg, 'preexisting fixture')
  await assert.rejects(downloadIntelArtifact(dmg, { wait, fetcher: async () => new Response('must not overwrite') }), /attempt 1\/2: download or local write failed/)
  assert.equal(await readFile(dmg, 'utf8'), 'preexisting fixture')
  await rm(dmg)
  let attempts = 0
  await assert.rejects(installIntelOrca(directory, {
    platform: 'darwin', arch: 'x64', fetcher: async () => { attempts++; return new Response('bad DMG') },
    execute: async () => assert.fail('unverified DMG reached a macOS install command')
  }), /checksum mismatch/)
  assert.equal(attempts, 1)
})

test('Intel download retries HTTP 408 and 5xx once, but never retries 403, 429 or an empty body', async t => {
  for (const status of [408, 500, 502, 504]) {
    const { dmg } = await fixture(t), notices = []
    let attempts = 0
    const result = await downloadIntelArtifact(dmg, {
      wait: async () => {}, onRetry: message => notices.push(message),
      fetcher: async () => ++attempts === 1 ? new Response('retryable', { status }) : new Response('recovered-' + status)
    })
    assert.equal(attempts, 2)
    assert.equal(result.attempts, 2)
    assert.equal(notices.length, 1)
    assert.match(notices[0], new RegExp(`HTTP ${status}`))
  }

  const noRetry = async () => assert.fail('unexpected retry')
  for (const status of [403, 429]) {
    const { dmg } = await fixture(t)
    await assert.rejects(downloadIntelArtifact(dmg, {
      wait: noRetry, fetcher: async () => new Response('denied', { status })
    }), new RegExp(`attempt 1/2: HTTP ${status}`))
    await assert.rejects(lstat(dmg), { code: 'ENOENT' })
  }

  const { dmg } = await fixture(t)
  await assert.rejects(downloadIntelArtifact(dmg, {
    wait: noRetry, fetcher: async () => new Response(null, { status: 200 })
  }), /attempt 1\/2: download or local write failed/)
})

test('Intel download retries all documented transient network codes without leaking raw error text', async t => {
  const codes = ['ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']
  for (const code of codes) {
    const { dmg } = await fixture(t), notices = []
    let attempts = 0
    const direct = code === 'ETIMEDOUT'
    const result = await downloadIntelArtifact(dmg, {
      wait: async () => {}, onRetry: message => notices.push(message),
      fetcher: async () => {
        if (++attempts === 1) {
          throw direct
            ? Object.assign(new Error('SECRET_SIGNED_URL'), { code })
            : new TypeError('SECRET_SIGNED_URL', { cause: Object.assign(new Error('INNER_SECRET'), { code }) })
        }
        return new Response('ok-' + code)
      }
    })
    assert.equal(result.attempts, 2)
    assert.equal(notices.length, 1)
    assert.match(notices[0], new RegExp(`transfer lost \\(${code}\\)`))
    assert.doesNotMatch(notices[0], /SECRET/)
  }

  const { dmg } = await fixture(t)
  let attempts = 0
  await assert.rejects(downloadIntelArtifact(dmg, {
    wait: async () => assert.fail('non-transient error must not retry'),
    fetcher: async () => { attempts++; throw Object.assign(new Error('SECRET_TLS'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }) }
  }), error => {
    assert.match(error.message, /attempt 1\/2: download or local write failed/)
    assert.doesNotMatch(error.message, /SECRET_TLS/)
    return true
  })
  assert.equal(attempts, 1)
})

test('Intel installer refuses a non-empty destination, wires cache callbacks and pins absolute system tools', async t => {
  const { directory } = await fixture(t)
  await writeFile(path.join(directory, 'existing.txt'), 'keep')
  await assert.rejects(installIntelOrca(directory, {
    platform: 'darwin', arch: 'x64',
    fetcher: async () => assert.fail('must not download into a non-empty destination'),
    execute: async () => assert.fail('must not execute commands for a non-empty destination')
  }), /destination must be empty/)
  assert.equal(await readFile(path.join(directory, 'existing.txt'), 'utf8'), 'keep')

  const fresh = await fixture(t), cacheNotes = []
  await assert.rejects(installIntelOrca(fresh.directory, {
    platform: 'darwin', arch: 'x64',
    cacheDirectory: 'relative-unsafe-cache',
    onCache: note => cacheNotes.push(note),
    fetcher: async () => new Response('wrong bytes'),
    execute: async () => assert.fail('unverified download must not mount')
  }), /checksum mismatch/)
  assert.equal(cacheNotes.length, 1)
  assert.match(cacheNotes[0], /unavailable/)

  const source = await readFile(new URL('../ci/intel/bootstrap-orca.mjs', import.meta.url), 'utf8')
  for (const snippet of [
    "'/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg]",
    "'/usr/bin/ditto'",
    "'/usr/bin/codesign', ['--verify', '--deep', '--strict', app]",
    "'/usr/bin/codesign', ['-dv', '--verbose=4', app]",
    "'/usr/bin/lipo', [path.join(app, 'Contents', 'MacOS', 'Orca'), '-verify_arch', 'x86_64']",
    "if (mounted) await execute('/usr/bin/hdiutil', ['detach', mount]"
  ]) {
    assert.ok(source.includes(snippet), `Missing Intel bootstrap verification step: ${snippet}`)
  }
})
