import { mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { configFrom, LAUNCH_REVIEW_VERSIONS, OPENRIG_VERSION } from '../src/runtime.mjs'

export function sandboxConfig(root, { install = false, rigPath, daemonPort, nodePath = process.execPath }) {
  const data = path.join(root, 'data')
  return configFrom({ provider: 'none', root: data, homePath: install ? '' : path.join(root, 'home'),
    // Pin the future private installation even before it exists. An empty rigPath would
    // discover a global rig through PATH and invalidate the first-install test.
    rigPath: install ? path.join(data, 'runtime', 'node_modules', '.bin', 'rig') : path.resolve(rigPath),
    nodePath, daemonPort: String(daemonPort) })
}

// Orca v1.4.258 upstream fixture contract. This is not a general --skip-onboarding flag.
// https://github.com/stablyai/orca/blob/v1.4.258/tests/e2e/helpers/orca-app.ts
export function isolatedProfileSeed() {
  return {
    settings: { telemetry: { optedIn: false, installId: '00000000-0000-4000-8000-000000000000', existedBeforeTelemetryRelease: false } },
    onboarding: { flowVersion: 4, closedAt: 1, outcome: 'dismissed', lastCompletedStep: -1 },
    ui: {
      featureTipsSeenIds: ['chat-ui-here', 'chat-ui-here-rollout-v1', 'agent-session-search', 'orca-cli', 'cmd-j-palette', 'voice-dictation'],
      contextualToursSeenIds: ['workspace-board', 'browser', 'tasks', 'automations', 'workspace-creation'],
      contextualToursAutoEligible: false, projectOrderManualDefaultNoticeDismissed: true,
      browserImportHintHidden: true, usagePercentageDisplayChangeNoticeDismissed: true,
      statusBarCompactChangeNoticeDismissed: true, codexTerminalServerIsolationNoticeSeen: true
    }
  }
}
export async function seedFreshOrcaProfile(directory) {
  await mkdir(directory, { recursive: true })
  if ((await readdir(directory)).length) throw new Error('Onboarding seed requires a new empty test profile; existing profiles are never modified')
  await writeFile(path.join(directory, 'orca-data.json'), JSON.stringify(isolatedProfileSeed(), null, 2) + '\n', { flag: 'wx' })
}

export function cleanCiEnvironment(source) {
  const allowed = /^(?:PATH|HOME|TMPDIR|TMP|TEMP|LANG|LC_[A-Z_]+|USER|LOGNAME|SHELL|TERM|DISPLAY|XDG_RUNTIME_DIR|__CF_USER_TEXT_ENCODING|NPM_CONFIG_CACHE|HOMEBREW_NO_AUTO_UPDATE|ORCA_CLI_COMMAND|OPENRIG_TEST_RIG)$/
  return { ...Object.fromEntries(Object.entries(source).filter(([key]) => allowed.test(key))), CI: 'true' }
}

export function processSampleState(sample, roots) {
  if (!sample.trim() || /^\s*Z/.test(sample)) return 'gone'
  if (roots.some(root => sample.includes(root))) return 'owned'
  if (sample.trim().split(/\s+/)[0].includes('E')) return 'exiting'
  return 'unproven'
}

export function optionValue(argv, name) {
  const index = argv.indexOf(name)
  if (index < 0) return null
  if (!argv[index + 1] || argv[index + 1].startsWith('--') || argv.indexOf(name, index + 1) >= 0) throw new Error(`Provide one value for ${name}`)
  return argv[index + 1]
}

export async function invokeOrcaJson(invoke, cli, argv, allowFailure = false, { signal } = {}) {
  let output
  try { output = await invoke(cli, [...argv, '--json'], { signal }) } catch (error) {
    signal?.throwIfAborted() // A cancelled CLI call must not be treated as successful JSON output.
    if (!error.stdout) throw error
    output = { stdout: error.stdout }
  }
  signal?.throwIfAborted()
  const value = JSON.parse(output.stdout)
  if (!value.ok && !allowFailure) throw new Error(`${value.error?.code}: ${value.error?.message}`)
  return value
}

export function formatSandboxError(error) {
  const parts = []
  for (let current = error, seen = new Set(); current !== undefined && current !== null && !seen.has(current) && parts.length < 4; current = current?.cause) {
    seen.add(current)
    const text = String(current)
    const message = current instanceof Error && current.message ? current.message : text
    if (!parts.some(part => part.includes(message))) parts.push(text)
  }
  return parts.join(' | cause: ') || String(error)
}

export const PI_RECONNECT_CHECKS = Object.freeze([
  'runtime-verified', 'daemon-opened', 'daemon-no-agents', 'native-empty-inventory', 'tui-console',
  'pi-live-review-keeps-follow', 'pi-live-hidden-result', 'pi-live-explicit-resume', 'pi-live-sqlite-identity',
  'stale-daemon-unavailable', 'pi-seat-preserved-after-daemon-restart', 'cleanup-complete'
])

export function assertPiReconnectReport(report) {
  if (report.exitCode !== 0 || report.error) throw new Error('Live Pi reconnect suite did not succeed')
  if (!Array.isArray(report.warnings) || report.warnings.length) throw new Error('Live Pi reconnect cleanup is unverified')
  if (report.visual !== 'native-panel-exercised') throw new Error('Native Live Pi panel evidence is missing')
  const version = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/
  const { orca, orcaCli, node, openrig } = report.versions || {}
  if (!version.test(orca) || orca !== orcaCli || !version.test(openrig) || !/^v\d+\.\d+\.\d+$/.test(node)) {
    throw new Error('Expected matching Orca desktop/CLI and observed OpenRig/Node versions')
  }
  if (!Array.isArray(report.checks)) throw new Error('Live Pi reconnect check evidence is missing')
  const seen = new Set()
  for (const check of report.checks) {
    if (typeof check?.id !== 'string' || typeof check.detail !== 'string' || !check.detail.trim()) throw new Error('Live Pi reconnect check has no evidence')
    if (seen.has(check.id)) throw new Error(`Duplicate Live Pi reconnect check: ${check.id}`)
    seen.add(check.id)
  }
  for (const id of PI_RECONNECT_CHECKS) if (!seen.has(id)) throw new Error(`Missing Live Pi reconnect check: ${id}`)
  if (report.checks.at(-1).id !== 'cleanup-complete') throw new Error('Live Pi reconnect cleanup must be the final check')
}

export const LIVE_CHECKS = ['runtime-verified', 'daemon-opened', 'daemon-no-agents', 'existing-daemon-start', 'tui-console', 'example-opened', 'two-seats', 'pod-inventory', 'native-relationships', 'example-stopped', 'templates-validated', 'frozen-launch-review', 'frozen-terminal-launch', 'unified-panel', 'topology-layout', 'topology-drilldown', 'report-tooltip', 'user-report-cards', 'user-report-controls', 'tui-controls', 'instance-controls', 'seat-start-controls', 'live-agent-controls', 'messages-controls', 'refresh-render-stability', 'refresh-visibility', 'cleanup-complete']
export function assertLiveReport(report, { install = false, nodeVersion = 'v22.23.4', rigVersion = OPENRIG_VERSION } = {}) {
  if (report.exitCode !== 0 || report.error) throw new Error('Live suite did not succeed')
  const frozenChecks = ['frozen-launch-review', 'frozen-terminal-launch']
  const compatibilityChecks = LAUNCH_REVIEW_VERSIONS.includes(String(rigVersion || '').split(' ')[0]) ? LIVE_CHECKS
    : [...LIVE_CHECKS.filter(id => !frozenChecks.includes(id)), 'frozen-launch-version-guard']
  const required = [...compatibilityChecks, ...(install ? ['install-opened', 'first-install'] : [])]
  for (const id of required) if (report.checks.filter(check => check.id === id).length !== 1) throw new Error(`Missing or duplicate live check: ${id}`)
  if (report.versions?.orca !== '1.4.258' || report.versions.node !== nodeVersion || report.versions.selectedNode !== nodeVersion) {
    throw new Error(`Live report must show both the harness and plugin using ${nodeVersion} with Orca 1.4.258`)
  }
  const observedRig = String(report.versions.openrig || '').trim().split(/\s+/, 1)[0]
  if (observedRig !== rigVersion) throw new Error(`Live report must show the plugin using OpenRig ${rigVersion}; observed ${observedRig || 'no version'}`)
  if (report.visual !== 'captured-seeded-profile') throw new Error('Unified panel capture is missing')
}
