import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readPodInventory } from '../src/pod-inventory.mjs'
import { configFrom } from '../src/runtime.mjs'

test('Native roster subprocess distinguishes healthy empty, outage and explicit alternate routing', async t => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'openrig-inventory-outage-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const root = await realpath(temporary), home = path.join(root, 'home')
  const native = path.join(home, '.openrig'), configured = path.join(root, 'configured'), rig = path.join(root, 'rig.mjs')
  const log = path.join(root, 'calls.jsonl')
  const defaultPort = 17459, configuredPort = 17460
  const record = port => JSON.stringify({ host: '127.0.0.1', port, pid: 123 })
  const update = (instance, reply) => writeFile(path.join(instance, 'reply.json'), JSON.stringify(reply))
  for (const [dir, port] of [[native, defaultPort], [configured, configuredPort]]) {
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'daemon.json'), record(port))
  }
  await writeFile(rig, `import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
const { OPENRIG_HOME: home, OPENRIG_URL: url, OPENRIG_HOST_SELECTED: host, OPENRIG_NODE_ID: node } = process.env
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ home, url, host, node, args }) + '\\n')
const reply = JSON.parse(readFileSync(path.join(home, 'reply.json'), 'utf8'))
console.log(JSON.stringify(reply.payload))
if (reply.stderr) console.error(reply.stderr)
process.exitCode = reply.exitCode ?? 0
`)
  const row = { rigId: 'fixture-rig', rigName: 'fixture', logicalId: 'dev.builder', podId: 'dev', podNamespace: 'dev',
    runtime: 'pi', canonicalSessionName: 'builder@fixture', sessionStatus: 'exited' }
  const config = configFrom({ root, homePath: home, instanceHome: configured, daemonPort: String(configuredPort) })
  const snapshot = { tools: { rig, node: process.execPath, tmux: '/fixture/tmux' } }
  const base = { PATH: process.env.PATH, HOME: '/unselected-home', OPENRIG_URL: 'http://unselected.invalid', OPENRIG_HOST_SELECTED: 'remote', OPENRIG_NODE_ID: 'foreign' }
  const read = source => readPodInventory(config, snapshot, source, undefined, base)

  await update(native, { payload: { entries: [] } })
  await update(configured, { payload: [row] })
  const empty = await read('tui')
  assert.deepEqual({ seats: empty.seats, pods: empty.pods }, { seats: [], pods: [] })
  assert.equal(empty.connection.matchesConfigured, false)

  // Do not report empty/OK merely because the failed CLI printed parseable empty JSON.
  await update(native, { exitCode: 1, payload: [], stderr: 'PRIVATE_FIXTURE_DIAGNOSTIC' })
  await assert.rejects(read('tui'), error => {
    assert.equal(error.code, 'daemon_unavailable')
    assert.doesNotMatch(error.message, /PRIVATE_FIXTURE_DIAGNOSTIC/)
    return true
  })
  const alternate = await read('configured')
  assert.equal(alternate.connection.matchesConfigured, true)
  assert.equal(alternate.seats[0].session, row.canonicalSessionName)

  await update(native, { payload: { entries: [row] } })
  const restored = await read('tui')
  assert.equal(restored.connection.key, empty.connection.key)
  assert.deepEqual(restored.seats, alternate.seats)
  const requests = (await readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(requests.map(({ home, url, host, node }) => [home, url, host, node]),
    [native, native, configured, native].map(dir => [dir, `http://127.0.0.1:${dir === native ? defaultPort : configuredPort}`, 'local', undefined]))
  for (const { args } of requests) {
    assert.deepEqual(args.slice(0, -1), ['ps', '--nodes', '-A', '--json', '--no-cleanup', '--fields'])
    assert.ok(args.at(-1).split(',').includes('podId'))
    assert.doesNotMatch(args.at(-1), /resumeToken|resumeCommand|transcript/)
  }
  assert.equal(await readFile(path.join(native, 'daemon.json'), 'utf8'), record(defaultPort))
  assert.equal(await readFile(path.join(configured, 'daemon.json'), 'utf8'), record(configuredPort))
})
