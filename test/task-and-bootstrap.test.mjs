import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { stageAction } from '../src/action-files.mjs'
import { configFrom, quote, run } from '../src/runtime.mjs'
import { checkTask, stageTaskBody, taskBodyPath, taskHash, validTaskId } from '../src/task-files.mjs'
import { installGitleaks } from '../ci/bootstrap-gitleaks.mjs'
import { installOrca, verifySignature } from '../ci/bootstrap-orca.mjs'
import { ORCA } from '../ci/settings.mjs'

const id = `qitem-orca-${'a'.repeat(32)}`

test('stageTaskBody rejects invalid IDs or foreign paths and locks staged body read-only', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'openrig-task-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  for (const badId of ['qitem-orca-' + 'A'.repeat(32), 'qitem-orca-short', '../escape', '', null]) {
    assert.equal(validTaskId(badId), false)
    await assert.rejects(stageTaskBody(root, { id: badId, bodyFile: taskBodyPath(root, id), body: 'x' }), { code: 'invalid_task' })
  }

  await assert.rejects(
    stageTaskBody(root, { id, bodyFile: path.join(root, 'other.txt'), body: 'x' }),
    { code: 'invalid_task' }
  )

  const bodyFile = taskBodyPath(root, id)
  await stageTaskBody(root, { id, bodyFile, body: 'immutable body' })
  assert.equal((await stat(bodyFile)).mode & 0o777, 0o400)
  assert.equal((await stat(path.join(root, 'actions'))).mode & 0o777, 0o700)
  assert.equal((await stat(path.dirname(bodyFile))).mode & 0o777, 0o700)
  assert.equal(await readFile(bodyFile, 'utf8'), 'immutable body')
})

test('checkTask handles invalid inputs, malformed JSON, mismatched identity, unknown states and bounded UTF-8 resolutions', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'openrig-check-task-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const rig = path.join(root, 'rig.mjs')
  await writeFile(rig, '#!/usr/bin/env node\n', { mode: 0o700 })
  const config = configFrom({ root })
  const snapshot = { tools: { rig, node: process.execPath } }
  const body = 'exact reviewed task body'
  const record = { id, destination: 'leader@rig', source: 'orca-gui@external', bodyHash: taskHash(body), config: JSON.stringify(config) }

  // Invalid ID or missing tools fail closed without invoking CLI.
  let invoked = 0
  const never = async () => { invoked++; return { ok: true, stdout: '{}' } }
  assert.equal((await checkTask(config, snapshot, { ...record, id: 'bad-id' }, never)).registration, 'unverified')
  assert.equal((await checkTask(config, { tools: { rig: null, node: process.execPath } }, record, never)).registration, 'unverified')
  assert.equal(invoked, 0)

  // Unreadable CLI stdout stays unverified.
  const badJson = await checkTask(config, snapshot, record, async () => ({ ok: true, stdout: '{broken' }))
  assert.equal(badJson.registration, 'unverified')
  assert.match(badJson.detail, /unreadable/)

  // Wrong qitemId, wrong destination, or non-string body stays unverified.
  for (const row of [
    { qitemId: `qitem-orca-${'b'.repeat(32)}`, destinationSession: record.destination, sourceSession: record.source, body, state: 'done' },
    { qitemId: id, destinationSession: 'other@rig', sourceSession: record.source, body, state: 'done' },
    { qitemId: id, destinationSession: record.destination, sourceSession: record.source, body: 42, state: 'done' }
  ]) {
    const res = await checkTask(config, snapshot, record, async () => ({ ok: true, stdout: JSON.stringify(row) }))
    assert.equal(res.registration, 'unverified')
    assert.match(res.detail, /does not match/)
  }

  // Unknown state normalizes to 'unknown'; whitespace-only resolution is omitted.
  const unknownState = await checkTask(config, snapshot, record, async () => ({
    ok: true,
    stdout: JSON.stringify({ qitemId: id, destinationSession: record.destination, sourceSession: record.source, body, state: 'future-state', resolution: '   \n\t  ' })
  }))
  assert.equal(unknownState.registration, 'verified')
  assert.equal(unknownState.state, 'unknown')
  assert.equal('resolution' in unknownState, false)

  // Oversized multibyte resolution (>16384 bytes) truncates cleanly on a UTF-8 codepoint boundary.
  const largeResolution = '🚀'.repeat(5000) // 20,000 bytes
  const truncated = await checkTask(config, snapshot, record, async () => ({
    ok: true,
    stdout: JSON.stringify({ qitemId: id, destinationSession: record.destination, sourceSession: record.source, body, state: 'done', resolution: largeResolution })
  }))
  assert.equal(truncated.registration, 'verified')
  assert.equal(truncated.state, 'done')
  assert.equal(truncated.resolution.truncated, true)
  assert.equal(truncated.resolution.bytes, 16384)
  assert.equal(truncated.resolution.totalBytes, 20000)
  assert.equal(truncated.resolution.body.includes('\uFFFD'), false)
})

test('stageAction handles roots containing spaces and single quotes safely', async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orca action's dir "))
  t.after(() => rm(root, { recursive: true, force: true }))
  const staged = await stageAction(root, `printf '%s' ${quote("hello 'world'")}`)
  const result = await run('/bin/sh', ['-c', staged.command])
  assert.equal(result.ok, true)
  assert.equal(result.stdout, "hello 'world'")
})

test('installGitleaks enforces ARM64 platform, HTTP status, 32 MiB limit and checksum before tar extraction', async t => {
  for (const [platform, arch] of [['darwin', 'x64'], ['linux', 'arm64'], ['linux', 'x64']]) {
    await assert.rejects(installGitleaks('/unused', { platform, arch }), /macOS ARM64/)
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'gitleaks-bootstrap-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const neverRun = async () => assert.fail('tar must not run before integrity passes')

  await assert.rejects(installGitleaks(dir, {
    platform: 'darwin', arch: 'arm64',
    fetcher: async () => new Response('down', { status: 503 }),
    execute: neverRun
  }), /download failed/)

  await assert.rejects(installGitleaks(dir, {
    platform: 'darwin', arch: 'arm64',
    fetcher: async () => new Response(null, { status: 200 }),
    execute: neverRun
  }), /download failed/)

  await assert.rejects(installGitleaks(dir, {
    platform: 'darwin', arch: 'arm64',
    fetcher: async () => new Response('wrong archive bytes'),
    execute: neverRun
  }), /checksum mismatch/)

  const dirBig = await mkdtemp(path.join(tmpdir(), 'gitleaks-size-test-'))
  t.after(() => rm(dirBig, { recursive: true, force: true }))
  const chunk = new Uint8Array(1024 * 1024)
  let sent = 0
  const oversized = new ReadableStream({
    pull(controller) {
      if (sent++ < 33) controller.enqueue(chunk)
      else controller.close()
    }
  })
  await assert.rejects(installGitleaks(dirBig, {
    platform: 'darwin', arch: 'arm64',
    fetcher: async () => new Response(oversized, { status: 200 }),
    execute: neverRun
  }), /exceeds the download limit/)
})

test('ARM64 installOrca enforces platform, empty destination, HTTP status, checksum and exact signature lines', async t => {
  for (const [platform, arch] of [['darwin', 'x64'], ['linux', 'arm64']]) {
    await assert.rejects(installOrca('/unused', { platform, arch }), /macOS ARM64/)
  }

  const nonEmpty = await mkdtemp(path.join(tmpdir(), 'orca-arm64-nonempty-'))
  t.after(() => rm(nonEmpty, { recursive: true, force: true }))
  await writeFile(path.join(nonEmpty, 'keep'), '1')
  await assert.rejects(installOrca(nonEmpty, {
    platform: 'darwin', arch: 'arm64',
    fetcher: async () => assert.fail('must not fetch into non-empty destination'),
    execute: async () => assert.fail('must not run commands')
  }), /must be empty/)

  const dir = await mkdtemp(path.join(tmpdir(), 'orca-arm64-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await assert.rejects(installOrca(dir, {
    platform: 'darwin', arch: 'arm64',
    fetcher: async () => new Response('unavailable', { status: 502 }),
    execute: async () => assert.fail('must not mount failed download')
  }), /download failed/)

  await assert.rejects(installOrca(dir, {
    platform: 'darwin', arch: 'arm64',
    fetcher: async () => new Response('corrupt dmg'),
    execute: async () => assert.fail('must not mount unverified DMG')
  }), /checksum mismatch/)

  for (const spoofed of [
    `Identifier=${ORCA.bundleId}\nTeamIdentifier=${ORCA.teamId}EXTRA\n`,
    `Identifier=${ORCA.bundleId}.spoof\nTeamIdentifier=${ORCA.teamId}\n`,
    `Identifier=${ORCA.bundleId}\n`,
    `TeamIdentifier=${ORCA.teamId}\n`
  ]) {
    assert.throws(() => verifySignature(spoofed), /pinned publisher/)
  }

  const source = await readFile(new URL('../ci/bootstrap-orca.mjs', import.meta.url), 'utf8')
  for (const snippet of ["'/usr/bin/hdiutil'", "'/usr/bin/ditto'", "'/usr/bin/codesign'", 'MAX_DMG_BYTES']) {
    assert.ok(source.includes(snippet), `Missing hardened bootstrap check: ${snippet}`)
  }
})
