import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, access, realpath, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { absolute, compareVersions, configFrom, environment, commandEnvironment, discover, managedRigPath, nodeSupported, quote, run, seatsFrom, rigInvocation, listSeats, selectRig } from '../src/runtime.mjs'

test('configuration rejects unknown fields, relative paths, shell lines and provider typos', () => {
  for (const value of [{ provider: 'magic' }, { daemonPort: '0' }, { daemonPort: '08080' }, { daemonPort: '043811' }, { daemonPort: '65535' }, { daemonPort: '43811;id' }, { nodePath: 'node' }, { root: '/' }, { tmuxPath: '/bin/tmux\nwhoami' }, { constructor: 'oops' }, { extraPath: '/bin:relative' }]) {
    assert.throws(() => configFrom(value), { code: 'invalid_config' })
  }
  assert.equal(absolute('~/tool', 'tool', '/test-home'), '/test-home/tool')
  assert.equal(configFrom({ provider: 'none' }).provider, 'none')
})

test('the Node version floor is 22 with no upper or even-major restriction', () => {
  for (const version of ['v22.0.0', '23.0.0', 'v24.1.0', 'v26.14.0', 'v35.0.0-nightly20261202']) {
    assert.equal(nodeSupported(version), true, version)
  }
  for (const version of ['v20.9.0', 'v21.99.0', '22.invalid', 'Infinity.0.0', 'oops']) {
    assert.equal(nodeSupported(version), false, version)
  }
})

test('instance environment removes parent identities but preserves ordinary credentials without reading them', () => {
  const config = configFrom({ root: '/private/plugin', nodePath: '/node/bin/node', tmuxPath: '/tmux/bin/tmux' })
  const env = environment(config, { HOME: '/person', PATH: '/usr/bin', OPENRIG_NODE_ID: 'seat', OPENRIG_DAEMON_URL: 'wrong', RIGGED_DB: '/wrong.sqlite', RIGGED_URL: 'http://127.0.0.1:9999', TMUX: 'other', CODEX_HOME: '/existing', API_KEY: 'not-read', NODE_OPTIONS: 'unsafe' })
  assert.equal(env.OPENRIG_HOME, '/private/plugin/instance')
  assert.equal(env.OPENRIG_NODE_ID, undefined)
  assert.equal(env.OPENRIG_DAEMON_URL, undefined)
  assert.equal(env.RIGGED_DB, undefined)
  assert.equal(env.RIGGED_URL, undefined)
  assert.equal(env.TMUX, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.CODEX_HOME, '/existing')
  assert.equal(env.API_KEY, 'not-read')
  assert.ok(env.PATH.startsWith('/node/bin:/tmux/bin:'))
  const isolated = environment(configFrom({ homePath: '/sandbox', codexHome: '/sandbox/codex' }), { HOME: '/person', CODEX_HOME: '/person/codex', CLAUDE_CONFIG_DIR: '/person/claude' })
  assert.equal(isolated.HOME, '/sandbox')
  assert.equal(isolated.CODEX_HOME, '/sandbox/codex')
  assert.equal(isolated.CLAUDE_CONFIG_DIR, undefined)
})

test('shared child environments preserve Intel MacPorts precedence without changing saved paths', () => {
  const originalPath = process.env.PATH
  const intel = { platform: 'darwin', arch: 'x64' }, base = { HOME: '/person', PATH: '/inherited/bin:/usr/bin' }
  const config = Object.freeze(configFrom({ nodePath: '/node/bin/node', tmuxPath: '/tmux/bin/tmux', extraPath: '/custom/bin' }))
  const parts = environment(config, base, intel).PATH.split(path.delimiter)
  assert.deepEqual(parts.slice(0, 2), ['/node/bin', '/tmux/bin'])
  assert.deepEqual(parts.slice(4, 8), ['/custom/bin', '/opt/local/bin', '/inherited/bin', '/usr/bin'])
  assert.equal(config.extraPath, '/custom/bin')
  assert.equal(base.PATH, '/inherited/bin:/usr/bin')
  assert.equal(process.env.PATH, originalPath)

  const explicit = environment(configFrom({ extraPath: '/first:/opt/local/bin:/last' }), base, intel).PATH.split(path.delimiter)
  assert.equal(explicit.filter(dir => dir === '/opt/local/bin').length, 1)
  assert.deepEqual(explicit.slice(2, 5), ['/first', '/opt/local/bin', '/last'])
  for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'ia32'], ['linux', 'x64']]) {
    assert.ok(!environment(config, base, { platform, arch }).PATH.split(path.delimiter).includes('/opt/local/bin'))
  }
  assert.ok(environment(configFrom({ extraPath: '/opt/local/bin' }), base, { platform: 'darwin', arch: 'arm64' }).PATH.split(path.delimiter).includes('/opt/local/bin'))
})

test('shell quoting preserves hostile-looking arguments literally', async () => {
  const value = "spaces ' quote; $(printf injected) \`whoami\`"
  const result = await run('/bin/sh', ['-c', "printf '%s' " + quote(value)])
  assert.equal(result.stdout, value)
  assert.equal(result.ok, true)
})

test('terminal environment clears stale account paths when sandbox HOME is chosen', async () => {
  const config = configFrom({ root: '/sandbox/data', homePath: '/sandbox/home' })
  const base = { HOME: '/real', CODEX_HOME: '/secret', CLAUDE_CONFIG_DIR: '/secret-claude', OPENRIG_NODE_ID: 'wrong', PATH: '/usr/bin:/bin' }
  const prefix = commandEnvironment(config, { tools: {} }, base)
  const result = await run('/bin/sh', ['-c', prefix + " printf '%s|%s|%s|%s' \"$HOME\" \"$CODEX_HOME\" \"$CLAUDE_CONFIG_DIR\" \"$OPENRIG_NODE_ID\""], { env: base })
  assert.equal(result.stdout, '/sandbox/home|||')

  // Terminal-inherited OpenRig/legacy Rigged identities and DB overrides are cleared even when absent from worker baseEnv,
  // while terminal-profile CODEX_HOME is preserved when no sandbox HOME override is configured.
  const regular = configFrom({ root: '/regular/data' })
  const regularPrefix = commandEnvironment(regular, { tools: {} }, { HOME: '/person', PATH: '/usr/bin:/bin' })
  const inherited = await run('/bin/sh', ['-c', regularPrefix + " printf '%s|%s|%s|%s' \"$OPENRIG_SESSION_NAME\" \"$RIGGED_DB\" \"$OPENRIG_DB\" \"$CODEX_HOME\""], {
    env: { HOME: '/person', PATH: '/usr/bin:/bin', OPENRIG_SESSION_NAME: 'parent@rig', RIGGED_DB: '/wrong.sqlite', OPENRIG_DB: '/wrong2.sqlite', CODEX_HOME: '/profile/codex' }
  })
  assert.equal(inherited.stdout, '|||/profile/codex')
})

test('discovery is read-only and does not require an agent, gh, docker or workspace apps', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'openrig-probe-'))
  try {
    const config = configFrom({ root: path.join(dir, 'not-created'), nodePath: process.execPath, rigPath: '/does-not-exist', tmuxPath: '/does-not-exist', provider: 'none' })
    const result = await discover(config, { baseEnv: { HOME: dir, PATH: '/usr/bin:/bin' }, platform: 'linux', arch: 'x64' })
    assert.equal(result.stage, 'dependencies-missing')
    assert.deepEqual(result.providers, [])
    assert.equal(result.tools.rig, null)
    assert.equal(result.tools.tmux, null)
    await assert.rejects(access(config.root))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('discovery rejects Electron or Node below 22 even when explicitly selected', async () => {
  const config = configFrom({ nodePath: process.execPath, rigPath: '/does-not-exist', tmuxPath: '/does-not-exist' })
  for (const info of [{ version: 'v21.99.0', electron: false }, { version: 'v26.14.0', electron: true }]) {
    const result = await discover(config, {
      platform: 'darwin', arch: 'arm64',
      execute: async () => ({ ok: true, stdout: JSON.stringify(info) })
    })
    assert.equal(result.tools.node, null)
    assert.equal(result.nodes[0].compatible, false)
    assert.equal(result.installed, false)
  }
})

test('skipping provider checks preserves the scan’s selected Node and SQLite probe', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'openrig-two-nodes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const claude = path.join(root, 'claude'), codex = path.join(root, 'codex')
  await Promise.all([mkdir(claude), mkdir(codex)])
  const node = path.join(codex, 'node'), rig = path.join(root, 'rig.mjs'), tools = [node, path.join(claude, 'node'), path.join(codex, 'codex'), path.join(claude, 'claude'), path.join(root, 'tmux'), rig]
  await Promise.all(tools.map(file => writeFile(file, '', { mode: 0o700 })))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: '@openrig/cli' }))
  const config = configFrom({ root, rigPath: rig, provider: 'codex' }), calls = []
  const options = { baseEnv: { HOME: root, PATH: [claude, codex, root].join(path.delimiter) }, platform: 'linux', arch: 'x64',
    execute: async (file, args) => {
      calls.push([file, args]); const flag = args.at(-1)
      return { ok: true, stdout: args[0] === '-p' ? JSON.stringify({ version: 'v22.0.0', electron: false }) : flag === '--version' ? '0.7.13' : flag === '-V' ? 'tmux 3.8' : '' }
    } }
  assert.equal((await discover(config, options)).tools.node, node)
  assert.equal(calls.some(([, args]) => args[0] === 'login'), true); calls.length = 0
  const withoutAuth = await discover(config, { ...options, checkProviders: false })
  assert.equal(withoutAuth.tools.node, node); assert.equal(withoutAuth.sqlite.status, 'ready'); assert.deepEqual(withoutAuth.providers, [])
  assert.ok(calls.some(([file, args]) => file === node && args[0] === '-e' && args[1].includes('better-sqlite3')))
  assert.equal(calls.some(([, args]) => args[0] === 'login'), false)
})

test('missing instance state never queries a daemon on a fallback port', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'openrig-no-state-'))
  let calls = 0
  try {
    await assert.rejects(listSeats(configFrom({ root: dir }), { tools: { node: process.execPath, rig: '/not-used', tmux: '/not-used' } }, async () => { calls++; return { ok: true, stdout: '[]' } }), { code: 'daemon_unavailable' })
    assert.equal(calls, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('seat projection requests supported native fields and leaves cwd unverified', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'openrig-fields-'))
  try {
    await mkdir(path.join(directory, 'instance'))
    await writeFile(path.join(directory, 'instance', 'daemon.json'), '{}')
    const rig = path.join(directory, 'rig.mjs'); await writeFile(rig, '')
    const result = await listSeats(configFrom({ root: directory }), { tools: { node: process.execPath, rig, tmux: '/fixture/tmux' } }, async (file, args) => {
      const fields = args[args.indexOf('--fields') + 1].split(',')
      assert.ok(fields.includes('model')); assert.equal(fields.includes('cwd'), false)
      assert.ok(args.includes('--no-cleanup'))
      return { ok: true, stdout: JSON.stringify({ entries: [{ rigId: 'r', rigName: 'demo', logicalId: 'dev.worker', canonicalSessionName: null, runtime: 'pi', sessionStatus: null, lifecycleState: 'detached', model: 'declared-model' }] }) }
    })
    assert.equal(result[0].cwd, null); assert.equal(result[0].model, 'declared-model')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('rig versions compare numerically and ignore build suffixes', () => {
  assert.equal(compareVersions('0.7.28 (18868049)', '0.7.13'), 1)
  assert.equal(compareVersions('0.7.13 (b69cc929)', '0.7.13'), 0)
  assert.equal(compareVersions('0.7.9', '0.7.13'), -1)
  assert.equal(compareVersions('0.10.0', '0.9.99'), 1)
  assert.equal(compareVersions('unknown', '0.7.13'), null)
})

test('a PATH rig newer than the managed pin wins; otherwise the managed copy is preferred', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'openrig-select-'))
  try {
    const bin = path.join(dir, 'bin'), root = path.join(dir, 'data')
    await mkdir(bin)
    const external = async version => {
      await writeFile(path.join(bin, 'rig'), `#!/bin/sh\n[ "$1" = --version ] && echo '${version} (external)'\n`)
      await chmod(path.join(bin, 'rig'), 0o755)
    }
    const config = configFrom({ root, nodePath: process.execPath, tmuxPath: '/does-not-exist', provider: 'none' })
    const managedBin = path.join(root, 'runtime', 'node_modules', '.bin')
    // Only these directories are searched, so the host's own rig installations cannot leak in.
    const select = async (extra = {}) => {
      const { rig, source } = await selectRig(configFrom({ ...config, ...extra }), { PATH: `${managedBin}:${bin}` }, process.execPath)
      return { rig, source }
    }
    assert.deepEqual(await select(), { rig: null, source: null })
    const managed = managedRigPath(config)
    await mkdir(path.dirname(managed), { recursive: true })
    await writeFile(managed, "console.log('0.7.13 (managed)')\n")
    // A missing node_modules/.bin link must not hide the managed package entry.
    assert.deepEqual(await select(), { rig: managed, source: 'managed' })
    await external('0.7.28')
    assert.deepEqual(await select(), { rig: path.join(bin, 'rig'), source: 'path' })
    for (const version of ['0.7.13', '0.7.12', 'not-a-version']) {
      await external(version)
      assert.deepEqual(await select(), { rig: managed, source: 'managed' }, `${version} on PATH is not newer than the managed pin`)
    }
    await rm(path.dirname(managed), { recursive: true })
    assert.deepEqual(await select(), { rig: path.join(bin, 'rig'), source: 'path' }, 'an older PATH rig is still used when nothing is managed')
    await rm(path.join(bin, 'rig'))
    await mkdir(managedBin, { recursive: true })
    await writeFile(path.join(managedBin, 'rig'), "#!/bin/sh\necho '0.7.13 (managed link)'\n", { mode: 0o755 })
    assert.deepEqual(await select(), { rig: null, source: null }, 'a managed bin link is never reported as an external PATH rig')
    assert.deepEqual(await select({ rigPath: path.join(managedBin, 'rig') }), { rig: path.join(managedBin, 'rig'), source: 'configured' })
    assert.deepEqual(await select({ rigPath: '/does-not-exist' }), { rig: null, source: 'configured' }, 'an explicit rigPath never falls back')
    // Discovery reports the selected rig and version; a fake rig first on PATH keeps this independent of the host.
    await mkdir(path.dirname(managed), { recursive: true })
    await writeFile(managed, "console.log('0.7.13 (managed)')\n")
    await external('0.7.28')
    const discovered = await discover(config, { baseEnv: { HOME: dir, PATH: `${bin}:/usr/bin:/bin` }, platform: 'linux', arch: 'x64' })
    assert.equal(discovered.rigSource, 'path'); assert.equal(discovered.rigVersion, '0.7.28 (external)')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a newer PATH rig with unusable SQLite falls back to a verified managed rig', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'openrig-sqlite-fallback-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const external = path.join(dir, 'external')
  const shim = path.join(external, 'rig')
  const tmux = path.join(dir, 'tmux')
  const config = configFrom({ root: path.join(dir, 'data'), nodePath: process.execPath, tmuxPath: tmux, extraPath: external })
  const managed = managedRigPath(config)
  const managedPackage = path.dirname(path.dirname(managed))
  const sqlite = pkg => path.join(pkg, 'node_modules', 'better-sqlite3', 'index.js')
  const workingBinding = "module.exports = class { prepare() { return { get() {} } } close() {} }\n"
  await mkdir(path.dirname(managed), { recursive: true })
  await mkdir(path.dirname(sqlite(managedPackage)), { recursive: true })
  await mkdir(external)
  await writeFile(path.join(managedPackage, 'package.json'), '{"name":"@openrig/cli"}')
  await writeFile(sqlite(managedPackage), workingBinding)
  await writeFile(managed, "console.log('0.7.13 (managed)')\n")
  await writeFile(shim, "#!/bin/sh\nprintf '0.7.28 (external)\\n'\n", { mode: 0o755 })
  await writeFile(tmux, "#!/bin/sh\nprintf 'tmux 3.8\\n'\n", { mode: 0o755 })
  const scan = (extra = {}) => discover({ ...config, ...extra }, { baseEnv: { HOME: dir, PATH: '' } })
  const state = result => [result.tools.rig, result.rigSource, result.rigVersion, result.sqlite.status, result.installed]
  const managedReady = [managed, 'managed', '0.7.13 (managed)', 'ready', true]

  assert.deepEqual(state(await scan()), managedReady, 'a shim outside its package cannot be verified')
  assert.deepEqual(state(await scan({ rigPath: shim })), [shim, 'configured', '0.7.28 (external)', 'unverified', false])
  await writeFile(path.join(external, 'package.json'), '{"name":"@openrig/cli"}')
  await mkdir(path.dirname(sqlite(external)), { recursive: true })
  await writeFile(sqlite(external), 'throw new Error("SQLite load failed")\n')
  assert.deepEqual(state(await scan()), managedReady, 'a failed SQLite load also triggers fallback')

  await rm(sqlite(managedPackage))
  assert.deepEqual(state(await scan()), [shim, 'path', '0.7.28 (external)', 'failed', false])
  await writeFile(sqlite(managedPackage), workingBinding)
  await writeFile(sqlite(external), workingBinding)
  assert.deepEqual(state(await scan()), [shim, 'path', '0.7.28 (external)', 'ready', true])
})

test('native Windows is refused rather than trying POSIX commands', async () => {
  await assert.rejects(discover(configFrom(), { platform: 'win32' }), { code: 'unsupported_platform' })
})

test('npm rig wrappers run with selected Node, not an arbitrary shebang runtime', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'openrig-entry-'))
  try {
    const file = path.join(dir, 'rig.js')
    await writeFile(file, '#!/usr/bin/env node\nconsole.log(1)')
    assert.deepEqual(await rigInvocation(file, '/chosen/node'), { file: '/chosen/node', args: [await realpath(file)] })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('seat identity survives occupant/session changes and arbitrary attach commands are ignored', () => {
  const row = { rigId: 'r', logicalId: 'build.agent', rigName: 'Demo', canonicalSessionName: 'first@demo', sessionStatus: 'running', needsAttention: true, tmuxAttachCommand: 'touch /never' }
  const first = seatsFrom([row])[0]
  const next = seatsFrom({ entries: [{ ...row, canonicalSessionName: 'successor@demo' }], truncated: false })[0]
  assert.throws(() => seatsFrom({ entries: [row], truncated: true }), { code: 'seat_list_truncated' })
  assert.equal(first.key, next.key)
  assert.equal(first.attention, true)
  assert.equal(first.tmuxAttachCommand, undefined)
  assert.throws(() => seatsFrom({ unexpected: [] }), { code: 'invalid_rig_output' })
  assert.deepEqual(seatsFrom([{}, null]), [])
})
