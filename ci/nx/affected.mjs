import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { cleanCiEnvironment } from '../../scripts/ci-support.mjs'

const exec = promisify(execFile)
const config = file => new URL(file, import.meta.url)
const readJson = async file => JSON.parse(await readFile(file, 'utf8'))
const baseline = 'test/fixtures/apple-silicon-baseline.json'
const sorted = values => [...new Set(values)].sort()

// Reviewed minimum consumers beyond the broad scopes. Check both names of a
// rename using the verified diff, even when a file no longer exists at HEAD.
const refreshConsumers = ['check-refresh', 'check-plugin-state']
const minimumTargetsByPath = new Map([
  ['src/plugin-client.mjs', refreshConsumers],
  ['src/plugin-state.mjs', refreshConsumers],
  ['src/refresh-loop.mjs', [...refreshConsumers, 'check-refresh-loop']],
  ['src/workspace-labels.mjs', ['check-workspace-labels']],
  ['test/refresh-clock.mjs', ['check-refresh', 'check-refresh-loop']],
  ['test/compile-topology-fixture.mjs', ['check-topology-client']],
  ['test/topology-client-fixture.mjs', ['check-topology-client']],
  [baseline, ['check-baseline-fixture']],
])

async function runCommand(file, args, { cwd, env, timeout, input }) {
  const command = exec(file, args, { cwd, env, timeout, maxBuffer: 2 * 1024 * 1024 })
  // A child that fails before consuming stdin can close the pipe early. Use its exit status.
  command.child.stdin.on('error', () => {})
  command.child.stdin.end(input)
  return command
}

function parseGraph(stdout, { name, targets }, knownTests) {
  const graph = JSON.parse(stdout).tasks?.tasks
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) throw new Error('Invalid Nx task graph')
  const selected = Object.entries(graph).map(([id, { target }]) => {
    if (target?.project !== name || id !== `${name}:${target.target}` || !Object.hasOwn(targets, target.target)) {
      throw new Error('Unexpected Nx target')
    }
    return target.target
  }).sort()
  if (!selected.includes('check-language')) throw new Error('Nx plan is missing the repository-wide check')
  const tests = sorted(selected.flatMap(target => {
    if (target === 'check-orca-live' || target === 'check-shipped-docs') return [] // Runner step markers.
    const mapped = targets[target].metadata?.tests
    if (!Array.isArray(mapped) || !mapped.length || !mapped.every(test => knownTests.includes(test))) {
      throw new Error('Invalid Nx test mapping')
    }
    return mapped
  }))
  if (!tests.includes('test/language.test.mjs')) throw new Error('Nx plan is missing the language test')
  return { targets: selected, tests }
}

function completeNxPlan(nx, { scopes, paths }, tests) {
  const targets = new Set(nx.targets)
  if (!nx.tests?.includes('test/language.test.mjs') || !nx.tests.every(file => tests.includes(file))) return false
  if (!targets.has('check-language') || (targets.size === 1 && paths.some(file => file !== 'AGENTS.md'))) return false
  // Verified scopes can veto a partial graph, not supply an alternate incremental plan.
  if (scopes.shippedDocs && (!targets.has('check-shipped-docs') || !targets.has('check-package'))) return false
  if (scopes.visualizer && !['check-orca-live', 'check-package', 'check-topology-client', 'check-visualizer'].every(target => targets.has(target))) return false
  if (scopes.sharedBaseline && !targets.has('check-intel-baseline')) return false
  return paths.every(file => (minimumTargetsByPath.get(file) ?? []).every(target => targets.has(target)))
}

export async function selectAffected(impact, { tests, cwd, env, affected = affectedPlan }) {
  if (impact.reason) return { fallbackReason: impact.reason }
  let nx
  try {
    nx = await affected({ paths: impact.paths, tests, cwd, env })
    if (nx.status !== 'selected') return { nx, fallbackReason: nx.reason ?? 'nx-plan-error' }
    if (nx.cleanupFailed) return { nx, fallbackReason: 'nx-cleanup-failed' }
    return { nx, fallbackReason: completeNxPlan(nx, impact, tests) ? null : 'nx-incomplete-plan' }
  } catch { return { nx, fallbackReason: 'nx-plan-error' } }
}

// Nx sees only an isolated target catalog and vetted paths (including deleted files),
// not the application checkout or its installed dependencies. No Nx target is executed.
export async function affectedPlan({ paths, tests, cwd, env = process.env, execute = runCommand }) {
  if (!paths.length || paths.some(file => !file || /[\x00-\x1f\x7f]/.test(file) || file.trim() !== file)) {
    return { status: 'unavailable', reason: 'nx-unsupported-paths', seconds: 0 }
  }
  const started = Date.now()
  let workspace, version, result, reason = 'nx-setup-failed'
  try {
    const [nx, project, shared] = await Promise.all([
      readJson(config('nx.json')), readJson(config('project.json')), readJson(path.join(cwd, baseline)),
    ])
    nx.namedInputs.reviewedShared = Object.keys(shared.files).sort().map(file => `{workspaceRoot}/${file}`)
    workspace = await mkdtemp(path.join(tmpdir(), 'openrig-nx-'))
    const npmrc = path.join(workspace, 'ci.npmrc')
    await Promise.all([
      copyFile(config('package.json'), path.join(workspace, 'package.json')),
      writeFile(path.join(workspace, 'nx.json'), JSON.stringify(nx)),
      writeFile(path.join(workspace, 'project.json'), JSON.stringify(project)),
      writeFile(npmrc, ''),
    ])
    const child = { cwd: workspace, env: { ...cleanCiEnvironment(env), NX_DAEMON: 'false', NX_NO_CLOUD: 'true',
      NX_NATIVE_FILE_CACHE_DIRECTORY: path.join(workspace, '.nx', 'native'), NO_COLOR: '1' } }
    const npm = ['--registry=https://registry.npmjs.org/', `--userconfig=${npmrc}`, '--fetch-retries=0', '--include=dev']
    reason = 'nx-install-failed'
    await execute('npm', ['install', '--prefer-online', '--package-lock', '--ignore-scripts', '--no-audit', '--no-fund',
      '--fetch-timeout=60000', ...npm], { ...child, timeout: 150000 })
    version = (await readJson(path.join(workspace, 'package-lock.json'))).packages?.['node_modules/nx']?.version
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) { version = undefined; throw new Error('Unverified Nx version') }
    reason = 'nx-audit-failed'
    const audit = await execute('npm', ['audit', '--package-lock-only', '--audit-level=low', '--json',
      '--fetch-timeout=15000', ...npm], { ...child, timeout: 25000 })
    if (JSON.parse(audit.stdout).metadata?.vulnerabilities?.total !== 0) throw new Error('Nx audit did not confirm zero findings')
    reason = 'nx-graph-failed'
    const graph = await execute(process.execPath, [path.join(workspace, 'node_modules', '.bin', 'nx'),
      'affected', '--stdin', '--graph=stdout', '-t', ...Object.keys(project.targets)],
    { ...child, timeout: 20000, input: `${paths.join('\n')}\n` })
    result = { status: 'selected', version, ...parseGraph(graph.stdout, project, tests) }
  } catch {
    // Keep npm/graph output, workspace paths and inherited diagnostics out of CI artifacts.
    result = { status: 'unavailable', reason, ...(version ? { version } : {}) }
  } finally {
    if (workspace) {
      try { await rm(workspace, { recursive: true, force: true }) }
      catch { result = { ...result, cleanupFailed: true } }
    }
  }
  return { ...result, seconds: (Date.now() - started) / 1000 }
}
