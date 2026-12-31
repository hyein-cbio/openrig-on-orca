import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, mkdir, stat, readFile, realpath } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { buildPlan, fingerprint, PlanStore } from '../src/plans.mjs'
import { configFrom, OPENRIG_VERSION, quote } from '../src/runtime.mjs'
import { resolveDaemonStart } from '../src/daemon-start.mjs'

const daemonOptions = { portFree: async () => true, execute: async (_file, _args, { env }) => ({ ok: true, stdout: JSON.stringify({ value: path.join(env.OPENRIG_HOME, 'openrig.sqlite') }) }) }

const config = configFrom({ root: '/private/plugin data' })
const workspace = { id: 'workspace-1', path: '/project with spaces', hostId: null }
const snapshot = { platform: 'darwin', installed: true, rigVersion: '0.7.13', ready: false, tools: { node: process.execPath, npm: '/usr/local/bin/npm', op: '/usr/local/bin/op', brew: '/opt/homebrew/bin/brew' } }

async function tuiPlan(t, body) {
  const root = await mkdtemp(path.join(tmpdir(), 'openrig-tui-plan-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const rig = path.join(root, 'rig.cjs')
  await writeFile(rig, body)
  const plan = await buildPlan('console', configFrom({ root }), { ...snapshot, tools: { ...snapshot.tools, rig } }, workspace)
  await assert.rejects(stat(plan.consoleRuntime), { code: 'ENOENT' })
  t.after(() => rm(plan.consoleRuntime, { recursive: true, force: true }))
  return { plan, root }
}

async function interruptConsole(command, { ready, signal, release }) {
  // stageAction uses exec, so this PID is the shell that owns the cleanup trap on both bash and dash.
  const child = spawn('/bin/sh', ['-c', `exec ${command}`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout })
  let closed = false
  child.once('close', () => { closed = true })
  const result = once(child, 'close')
  const timeout = delay(10_000, null, { ref: false })
  try {
    assert.equal(await Promise.race([once(lines, 'line').then(([line]) => line), result, timeout]), ready, 'console fixture did not become ready')
    process.kill(-child.pid, signal)
    await release?.()
    const status = await Promise.race([result, timeout])
    assert.ok(status, 'console did not exit after the signal')
    return status
  } finally {
    if (!closed && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    lines.close()
    await result
  }
}

test('TUI sockets are short and private, created only by confirmation execution, cleaned on exit and collision-safe', async t => {
  const { plan } = await tuiPlan(t, `
    const { statSync } = require('node:fs'); const { dirname } = require('node:path');
    const socket = process.env.OPENRIG_TUI_SOCKET;
    console.log(JSON.stringify({arg:process.argv[2],socket,noKernel:process.env.OPENRIG_NO_KERNEL,mode:statSync(dirname(socket)).mode & 0o777}));
    process.exit(7);
  `)
  const runtime = plan.consoleRuntime, socket = path.join(runtime, 'control.sock'), run = promisify(execFile)
  assert.match(runtime, /^\/tmp\/orca-tui-[a-f0-9]{32}$/)
  assert.ok(Buffer.byteLength(socket) < 100)
  assert.ok(plan.writes.includes(runtime))
  await assert.rejects(run('/bin/sh', ['-c', plan.command]), error => {
    assert.equal(error.code, 7)
    assert.deepEqual(JSON.parse(error.stdout), { arg: 'tui', socket, noKernel: '1', mode: 0o700 })
    return true
  })
  await assert.rejects(stat(runtime), { code: 'ENOENT' })
  await mkdir(runtime, { mode: 0o700 })
  const sentinel = path.join(runtime, 'sentinel')
  await writeFile(sentinel, 'Do not overwrite')
  await assert.rejects(run('/bin/sh', ['-c', plan.command]), error => error.code !== 7 && error.stdout === '')
  assert.equal(await readFile(sentinel, 'utf8'), 'Do not overwrite')
})

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
  test(`TUI cleans its socket directory on ${signal} after launch`, async t => {
    const { plan } = await tuiPlan(t, 'setInterval(() => {}, 1000); console.log("ready");')
    assert.deepEqual(await interruptConsole(plan.command, { signal, ready: 'ready' }), [null, signal])
    await assert.rejects(stat(plan.consoleRuntime), { code: 'ENOENT' })
  })
}

for (const collision of [false, true]) {
  test(`TUI startup interrupted during ${collision ? 'a directory collision' : 'socket reservation'} preserves directory ownership`, async t => {
    const { plan, root } = await tuiPlan(t, 'console.log("unexpected TUI launch"); process.exit(7);')
    const runtime = plan.consoleRuntime, sentinel = path.join(runtime, 'sentinel')
    if (collision) {
      await mkdir(runtime, { mode: 0o700 })
      await writeFile(sentinel, 'Do not overwrite')
    }
    const fixture = path.join(root, 'mkdir-fixture')
    await writeFile(fixture, `#!/bin/sh
/bin/mkdir "$@"
status=$?
printf 'mkdir:%s\\n' "$status"
while [ ! -f "\${0%/*}/release" ]; do /bin/sleep 0.02; done
exit "$status"
`, { mode: 0o700 })
    // Pause after the real mkdir but before the command can observe its exit status.
    // The mkdir token is inside the plan's already single-quoted shell body.
    const command = plan.command.replace('/bin/mkdir', () => quote(quote(fixture)).slice(1, -1))
    const status = await interruptConsole(command, {
      signal: 'SIGTERM', ready: collision ? 'mkdir:1' : 'mkdir:0', release: () => writeFile(path.join(root, 'release'), '')
    })
    if (collision) {
      assert.deepEqual(status, [1, null])
      assert.equal(await readFile(sentinel, 'utf8'), 'Do not overwrite')
    } else {
      await assert.rejects(stat(runtime), { code: 'ENOENT' })
      assert.deepEqual(status, [null, 'SIGTERM'])
    }
  })
}
test('OpenRig install is pinned, private, reviewed and does not run rig setup', async () => {
  const plan = await buildPlan('install-rig', config, snapshot, workspace)
  assert.match(plan.command, /managed-runtime\/package-lock\.json/)
  assert.match(plan.command, /plugin.*run/)
  // 1Password resolves a plugin by command name, not an absolute npm path.
  assert.match(plan.command, /'run'\W+'--'\W+'npm'\W+'ci'\W+'--ignore-scripts'/)
  assert.doesNotMatch(plan.command, /usr\/local\/bin\/npm/)
  assert.doesNotMatch(plan.command, /npm install|--prefix|@openrig\/cli@/, 'npm ci installs only the shipped lockfile')
  assert.match(plan.command, /cd -- \W+[^']*plugin data\/runtime\W/)
  assert.doesNotMatch(plan.command, /install.*-g\b|rig setup|herdr|ghostty/)
  assert.ok(plan.warnings.some(w => w.includes('native SQLite') && w.includes('SHA-512')))
})

test('the managed runtime lockfile pins OpenRig 0.8.7 and every dependency to registry bytes', async () => {
  const manifest = JSON.parse(await readFile(new URL('../managed-runtime/package.json', import.meta.url), 'utf8'))
  const lock = JSON.parse(await readFile(new URL('../managed-runtime/package-lock.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.dependencies, { '@openrig/cli': OPENRIG_VERSION })
  assert.equal(lock.lockfileVersion, 3)
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies)
  assert.equal(lock.packages['node_modules/@openrig/cli'].version, OPENRIG_VERSION)
  // Check the copy resolved by OpenRig, including a nested copy that could shadow a patched root dependency.
  // Every copy in the tree, nested ones included, must resolve to the security override.
  for (const dependency of ['@hono/node-server', 'tar', 'ws']) {
    const pin = manifest.overrides[dependency]
    assert.match(pin, /^\d+\.\d+\.\d+$/)
    const copies = Object.entries(lock.packages).filter(([name]) => name.endsWith(`node_modules/${dependency}`))
    assert.ok(copies.length > 0, `${dependency} is in the lockfile`)
    for (const [name, entry] of copies) assert.equal(entry.version, pin, `${name} must resolve to the security override`)
  }
  const entries = Object.entries(lock.packages).filter(([name]) => name)
  assert.ok(entries.length > 100)
  for (const [name, entry] of entries) {
    assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/, name)
    assert.ok(entry.resolved.startsWith('https://registry.npmjs.org/'), name)
    assert.equal(entry.os ?? entry.cpu, undefined, `${name} must not make the lock platform-specific`)
  }
})

test('tmux supports existing brew and Linux package managers, no brew is not a hidden dependency', async () => {
  const brew = await buildPlan('install-tmux', config, snapshot, workspace)
  assert.match(brew.command, /homebrew\/bin\/brew/)
  const linux = await buildPlan('install-tmux', config, { ...snapshot, platform: 'linux', tools: { 'apt-get': '/usr/bin/apt-get', sudo: '/usr/bin/sudo' } }, workspace)
  assert.match(linux.command, /sudo.*apt-get.*install.*tmux/)
  await assert.rejects(buildPlan('install-tmux', config, { ...snapshot, tools: {} }, workspace), { code: 'manual_install_required' })
})

test('no agent is required to start a daemon but no kernel or team starts with it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'openrig-plan-'))
  try {
    const rig = path.join(dir, 'rig.js')
    await writeFile(rig, '#!/usr/bin/env node\n')
    const tools = { ...snapshot, tools: { ...snapshot.tools, rig } }, local = configFrom({ root: dir })
    await assert.rejects(buildPlan('start-daemon', local, tools, workspace), { code: 'daemon_target_required' })
    const daemon = await resolveDaemonStart(local, tools, 'configured', undefined, undefined, daemonOptions)
    const plan = await buildPlan('start-daemon', daemon.config, tools, workspace, { daemon: daemon.scope })
    assert.match(plan.command, /--no-kernel/)
    assert.ok(plan.warnings.some(w => w.includes('OPENRIG_HOME alone')))
    const dashboard = await buildPlan('console', config, { ...snapshot, tools: { ...snapshot.tools, rig } }, workspace)
    assert.match(dashboard.command, /'tui'/)
    assert.doesNotMatch(dashboard.command, /--shared|terminal.*open.*saved:kernel/)
    // Match quoted CLI tokens, not "rig...up" inside an inherited PATH (e.g. a
    // checkout named openrig followed by an OS bootstrap directory).
    assert.doesNotMatch(dashboard.command, /'daemon'|'start'|'up'/)
    await assert.rejects(buildPlan('launch-team', config, { ...snapshot, tools: { ...snapshot.tools, rig } }, workspace, { spec: 'starter' }), { code: 'agent_setup_required' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a fresh daemon review refuses a database that appears before terminal execution', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'openrig fresh launch '))), run = promisify(execFile)
  try {
    const home = path.join(root, 'instance'), database = path.join(home, 'openrig.sqlite'), rig = path.join(root, 'rig.mjs')
    await mkdir(home); await writeFile(rig, `if (process.argv[2] === 'config') console.log(JSON.stringify({ value: ${JSON.stringify(database)} }));\nelse console.log('UNEXPECTED RIG INVOCATION');\n`)
    const local = configFrom({ root, homePath: root })
    const tools = { ...snapshot, tools: { ...snapshot.tools, rig } }
    const daemon = await resolveDaemonStart(local, tools, 'configured', undefined, undefined, daemonOptions)
    const plan = await buildPlan('start-daemon', daemon.config, tools, workspace, { daemon: daemon.scope })
    const original = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(84)])
    await writeFile(database, original)
    await assert.rejects(run('/bin/sh', ['-c', plan.command]), error => /database or its files changed after review/.test(error.stderr) && !error.stdout.includes('UNEXPECTED'))
    assert.deepEqual(await readFile(database), original)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('provider package is resolved to an exact official registry version', async () => {
  const urls = []
  const plan = await buildPlan('install-codex', config, snapshot, workspace, {}, {
    fetcher: async url => { urls.push(url); return { ok: true, json: async () => ({ version: '1.2.3' }) } }
  })
  assert.equal(urls[0], 'https://registry.npmjs.org/%40openai%2Fcodex/latest')
  assert.match(plan.command, /@openai\/codex@1\.2\.3/)
  assert.doesNotMatch(plan.command, /@latest/)
})

test('provider installation rejects malformed registry versions before any execution', async () => {
  await assert.rejects(buildPlan('install-codex', config, snapshot, workspace, {}, {
    fetcher: async () => ({ ok: true, json: async () => ({ version: '1.2.3;touch /tmp/no' }) })
  }), { code: 'download_failed' })
})

test('remote workspace operations are refused, never silently run locally', async () => {
  await assert.rejects(buildPlan('install-rig', config, snapshot, { ...workspace, hostId: 'ssh:remote' }), { code: 'local_workspace_required' })
  const local = await buildPlan('install-rig', config, snapshot, { ...workspace, hostId: 'local' })
  assert.equal(local.workspaceId, workspace.id)
})

test('a command too large for complete review is rejected before confirmation', async () => {
  await assert.rejects(buildPlan('install-rig', config, snapshot, workspace, {}, { baseEnv: { PATH: 'x'.repeat(13000), HOME: '/fixture' } }), { code: 'plan_display_too_large' })
})

test('confirmation stores the exact server plan, not a mutable panel command', () => {
  const store = new PlanStore()
  const original = { command: 'safe', action: 'install-rig', queueTask: { body: 'reviewed', id: 'reserved' } }
  const plan = store.add(original, 'config')
  original.command = 'changed'
  plan.command = 'injected'
  plan.queueTask.body = 'injected body'; plan.queueTask.id = 'other'
  const stored = store.consume(plan.id, 'config')
  assert.equal(stored.command, 'safe'); assert.equal(stored.queueTask.body, 'reviewed'); assert.equal(stored.queueTask.id, 'reserved')
  assert.throws(() => store.consume(plan.id, 'config'), { code: 'plan_expired' })
})

test('plans expire, invalidate after configuration/workspace changes, and are one use', () => {
  let clock = 0
  const store = new PlanStore(() => clock)
  const plan = store.add({ command: 'safe' }, fingerprint(config, workspace))
  assert.throws(() => store.consume(plan.id, fingerprint({ ...config, root: '/different' }, workspace)), { code: 'plan_stale' })
  const expired = store.add({}, 'same')
  clock = 300001
  assert.throws(() => store.consume(expired.id, 'same'), { code: 'plan_expired' })
})
