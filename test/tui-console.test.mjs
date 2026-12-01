import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { configFrom } from '../src/runtime.mjs'
import { recheckTuiConsole, resolveTuiConsole } from '../src/tui-console.mjs'

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'openrig-tui-console-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const nativeHome = path.join(home, '.openrig')
  const configuredHome = path.join(root, 'configured-instance')
  const rig = path.join(root, 'rig.mjs')
  const altRig = path.join(root, 'rig-alt.mjs')
  await Promise.all([mkdir(nativeHome, { recursive: true }), mkdir(configuredHome, { recursive: true })])
  await Promise.all([
    writeFile(path.join(nativeHome, 'daemon.json'), JSON.stringify({ host: '127.0.0.1', port: 17450, pid: 100 })),
    writeFile(path.join(configuredHome, 'daemon.json'), JSON.stringify({ host: '127.0.0.1', port: 17451, pid: 101 })),
    writeFile(rig, '#!/usr/bin/env node\n', { mode: 0o700 }),
    writeFile(altRig, '#!/usr/bin/env node\n', { mode: 0o700 })
  ])
  const config = configFrom({ root: path.join(root, 'data'), homePath: home, instanceHome: configuredHome, daemonPort: '17451' })
  const snapshot = { rigVersion: '0.7.13', tools: { rig, node: process.execPath, tmux: '/fixture/tmux' } }
  const execute = async () => ({ ok: true, stdout: JSON.stringify({ entries: [] }) })
  return { root, home, nativeHome, configuredHome, rig, altRig, config, snapshot, execute }
}

test('resolveTuiConsole validates source, availability, expectedKey and binds canonical paths', async t => {
  const f = await fixture(t)
  for (const invalidSource of ['other', '', null]) {
    await assert.rejects(resolveTuiConsole(f.config, f.snapshot, invalidSource, undefined, { execute: f.execute }), { code: 'invalid_console_source' })
  }

  const configured = await resolveTuiConsole(f.config, f.snapshot, 'configured', undefined, { execute: f.execute })
  assert.equal(configured.scope.source, 'configured')
  assert.equal(configured.scope.home, f.configuredHome)
  assert.equal(configured.scope.port, '17451')
  assert.equal(configured.scope.endpoint, 'http://127.0.0.1:17451')
  assert.equal(configured.scope.cli, await realpath(f.rig))
  assert.equal(configured.scope.node, await realpath(process.execPath))
  assert.equal(configured.scope.version, '0.7.13')

  const tui = await resolveTuiConsole(f.config, f.snapshot, 'tui', undefined, { execute: f.execute })
  assert.equal(tui.scope.source, 'tui')
  assert.equal(tui.scope.home, f.nativeHome)
  assert.equal(tui.scope.port, '17450')
  assert.notEqual(tui.scope.key, configured.scope.key)

  await assert.rejects(resolveTuiConsole(f.config, f.snapshot, 'tui', configured.scope.key, { execute: f.execute }), { code: 'console_changed' })
  await assert.rejects(resolveTuiConsole(f.config, f.snapshot, 'tui', 123, { execute: f.execute }), { code: 'console_changed' })

  await rm(path.join(f.nativeHome, 'daemon.json'))
  await assert.rejects(resolveTuiConsole(f.config, f.snapshot, 'tui', undefined, { execute: f.execute }), { code: 'console_unavailable' })
})

test('recheckTuiConsole accepts unchanged symlink aliases and refuses changed version, CLI, node or daemon port', async t => {
  const f = await fixture(t)
  const resolved = await resolveTuiConsole(f.config, f.snapshot, 'tui', undefined, { execute: f.execute })

  // A symlink resolving to the same canonical CLI remains valid.
  const rigLink = path.join(f.root, 'rig-link.mjs')
  await symlink(f.rig, rigLink)
  await recheckTuiConsole(f.config, { ...f.snapshot, tools: { ...f.snapshot.tools, rig: rigLink } }, resolved.scope, { execute: f.execute })

  // Changed advertised CLI version is refused.
  await assert.rejects(
    recheckTuiConsole(f.config, { ...f.snapshot, rigVersion: '0.7.26' }, resolved.scope, { execute: f.execute }),
    { code: 'console_changed' }
  )

  // Changed canonical CLI target is refused even with the same version string.
  await assert.rejects(
    recheckTuiConsole(f.config, { ...f.snapshot, tools: { ...f.snapshot.tools, rig: f.altRig } }, resolved.scope, { execute: f.execute }),
    { code: 'console_changed' }
  )

  // Changed daemon port in native daemon.json changes connection key and is refused.
  await writeFile(path.join(f.nativeHome, 'daemon.json'), JSON.stringify({ host: '127.0.0.1', port: 17499, pid: 100 }))
  await assert.rejects(
    recheckTuiConsole(f.config, f.snapshot, resolved.scope, { execute: f.execute }),
    { code: 'console_changed' }
  )

  // Unreachable daemon during recheck is refused without falling back.
  await writeFile(path.join(f.nativeHome, 'daemon.json'), JSON.stringify({ host: '127.0.0.1', port: 17450, pid: 100 }))
  await assert.rejects(
    recheckTuiConsole(f.config, f.snapshot, resolved.scope, { execute: async () => ({ ok: false, stdout: '', stderr: 'offline' }) }),
    { code: 'daemon_unavailable' }
  )
})
