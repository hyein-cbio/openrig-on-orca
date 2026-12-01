import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import activateOriginal from '../worker'
import { configFrom } from '../runtime.mjs'
import { intelHost } from './runtime.mjs'
import * as workerModule from './worker'

const intelForcedModule = {
  default(orca: OrcaWorkerApi): void {
    activateOriginal(intelHost(orca, 'darwin', 'x64'))
  }
}

const arm64ForcedModule = {
  default(orca: OrcaWorkerApi): void {
    activateOriginal(intelHost(orca, 'darwin', 'arm64'))
  }
}

test('additional Intel worker activation retains the original no-side-effects contract', async () => {
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker(workerModule, { host })
  try {
    assert.equal(host.calls.length, 0)
    await assert.rejects(worker.request('setup.execute', { planId: 'unprepared', workspaceId: 'none' }), /Choose an existing local Orca workspace/)
    assert.equal(host.callsOf('terminal.create').length, 0)
  } finally { await worker.deactivate() }
})

test('additional Intel worker reuses the original configuration flow without persisting its path defaults', async () => {
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const state = await worker.request('environment.scan')
    const expected = process.platform === 'darwin' && process.arch === 'x64' ? '/opt/local/bin' : ''
    assert.equal(state.config.extraPath, expected)
    assert.equal(host.callsOf('storage.set').length, 0)
    assert.equal(host.callsOf('terminal.create').length, 0)
    await assert.rejects(worker.request('config.save', { provider: 'invalid' } as never), /Choose none/)
    assert.equal(host.callsOf('storage.set').length, 0)
  } finally { await worker.deactivate() }
})

test('simulated darwin/x64 Intel adapter injects MacPorts in memory without persisting it on save', async () => {
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker(intelForcedModule, { host })
  try {
    assert.equal(host.calls.length, 0)
    const initial = await worker.request('environment.scan')
    assert.equal(initial.config.extraPath, '/opt/local/bin')
    assert.equal(host.callsOf('storage.set').length, 0)

    const savedExplicit = await worker.request('config.save', configFrom({ extraPath: '/custom/bin' }))
    assert.equal(savedExplicit.config.extraPath, '/custom/bin:/opt/local/bin')
    assert.equal((host.data().storage['config.v1'] as { extraPath: string }).extraPath, '/custom/bin')

    const savedEmpty = await worker.request('config.save', configFrom({ extraPath: '' }))
    assert.equal(savedEmpty.config.extraPath, '/opt/local/bin')
    assert.equal((host.data().storage['config.v1'] as { extraPath: string }).extraPath, '')

    const rescan = await worker.request('environment.scan')
    assert.equal(rescan.config.extraPath, '/opt/local/bin')
    assert.equal(host.callsOf('storage.set').length, 2)
    assert.equal(host.callsOf('terminal.create').length, 0)
  } finally { await worker.deactivate() }
})

test('simulated darwin/x64 Intel adapter preserves non-config storage, examples listing and original worker guards', async () => {
  const exampleRecord = {
    id: 'abcdef012345',
    kind: 'demo',
    rigName: 'orca-example-demo-abcdef012345',
    directory: '/sandbox/examples/abcdef012345',
    specPath: '/sandbox/examples/abcdef012345/rig.yaml',
    configRoot: '/sandbox/data'
  }
  const host = mockHost({
    results: { 'workspace.list': { workspaces: [], truncated: false } },
    storage: {
      'config.v1': { root: '/sandbox/data', extraPath: '/opt/local/bin:/user/bin' },
      'example:abcdef012345': exampleRecord,
      'example:fedcba543210': { ...exampleRecord, id: 'fedcba543210', configRoot: '/other/data' },
      'other:key': { ignored: true }
    }
  })
  const worker = await mountWorker(intelForcedModule, { host })
  try {
    const state = await worker.request('environment.scan')
    assert.equal(state.config.extraPath, '/opt/local/bin:/user/bin')
    const listed = await worker.request('examples.list')
    assert.deepEqual(listed.examples, [exampleRecord])
    await assert.rejects(worker.request('terminal.reveal', { terminalId: 'term_unowned' }), /No saved receipt/)
    await assert.rejects(worker.request('setup.execute', { planId: 'unprepared', workspaceId: 'none' }), /Choose an existing local Orca workspace/)
    assert.equal(host.callsOf('storage.set').length, 0)
    assert.equal(host.callsOf('terminal.create').length, 0)
  } finally { await worker.deactivate() }
})

test('simulated darwin/arm64 host passes through without adding MacPorts default path', async () => {
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker(arm64ForcedModule, { host })
  try {
    const state = await worker.request('environment.scan')
    assert.equal(state.config.extraPath, '')
    assert.equal(host.callsOf('storage.set').length, 0)
  } finally { await worker.deactivate() }
})
