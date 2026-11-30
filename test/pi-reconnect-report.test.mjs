import assert from 'node:assert/strict'
import test from 'node:test'
import { assertPiReconnectReport } from '../scripts/ci-support.mjs'

const required = [
  'runtime-verified', 'daemon-opened', 'daemon-no-agents', 'native-empty-inventory', 'tui-console',
  'pi-live-review-keeps-follow', 'pi-live-hidden-result', 'pi-live-explicit-resume', 'pi-live-sqlite-identity',
  'stale-daemon-unavailable', 'pi-seat-preserved-after-daemon-restart', 'cleanup-complete'
]
const evidence = id => ({ id, detail: `Observed: ${id}` })
const report = () => ({ exitCode: 0, warnings: [], visual: 'native-panel-exercised',
  versions: { orca: '1.4.284', orcaCli: '1.4.284', openrig: '0.7.26', node: 'v22.23.1' }, checks: required.map(evidence) })

test('native Live Pi report requires evidence for every lifecycle step and rejects duplicates', () => {
  assert.doesNotThrow(() => assertPiReconnectReport(report()))
  for (const id of required) {
    const data = report()
    data.checks = data.checks.filter(check => check.id !== id)
    assert.throws(() => assertPiReconnectReport(data), { message: `Missing Live Pi reconnect check: ${id}` })
    data.checks.push(evidence(id), evidence(id))
    assert.throws(() => assertPiReconnectReport(data), { message: `Duplicate Live Pi reconnect check: ${id}` })
  }
  const blank = report()
  blank.checks[0].detail = ' '
  assert.throws(() => assertPiReconnectReport(blank), /has no evidence/)
})

test('native Live Pi report rejects misleading success, cleanup, panel and version metadata', () => {
  const clean = report()
  for (const [change, expected] of [
    [{ exitCode: 1 }, /did not succeed/],
    [{ error: 'earlier assertion failed' }, /did not succeed/],
    [{ warnings: ['Cleanup not verified'] }, /cleanup is unverified/],
    [{ warnings: undefined }, /cleanup is unverified/],
    [{ checks: {} }, /check evidence is missing/],
    [{ checks: [...clean.checks, evidence('after-cleanup')] }, /cleanup must be the final check/],
    [{ visual: 'fixture-only' }, /panel evidence is missing/],
    [{ versions: { ...clean.versions, orcaCli: '1.4.258' } }, /matching Orca/],
    [{ versions: { ...clean.versions, openrig: null } }, /observed OpenRig/],
    [{ versions: { ...clean.versions, node: 'unknown' } }, /observed OpenRig/]
  ]) assert.throws(() => assertPiReconnectReport({ ...clean, ...change }), expected)
})
