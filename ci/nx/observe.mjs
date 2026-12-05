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
  const tests = sorted(selected.flatMap(target => targets[target].metadata?.tests ?? []))
  if (!tests.every(test => knownTests.includes(test))) throw new Error('Nx plan refers to an unknown test')
  return { targets: selected, tests }
}

// Nx sees only an isolated target catalog and vetted paths (including deleted files),
// not the application checkout or its installed dependencies. No Nx target is executed.
export async function observeNxBatch({ pathSets, tests, cwd, env = process.env, execute = runCommand }) {
  const started = Date.now()
  const seconds = () => (Date.now() - started) / 1000
  const results = pathSets.map(paths => (!paths.length || paths.some(file => !file || /[\x00-\x1f\x7f]/.test(file) || file.trim() !== file))
    ? { status: 'unavailable', reason: 'nx-unsupported-paths', seconds: 0 } : null)
  if (results.every(Boolean)) return results
  let workspace, version, cleanupFailed, reason = 'nx-setup-failed'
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
    for (const [index, paths] of pathSets.entries()) {
      if (results[index]) continue
      try {
        const graph = await execute(process.execPath, [path.join(workspace, 'node_modules', '.bin', 'nx'),
          'affected', '--stdin', '--graph=stdout', '-t', ...Object.keys(project.targets)],
        { ...child, timeout: 20000, input: `${paths.join('\n')}\n` })
        results[index] = { status: 'compared', version, ...parseGraph(graph.stdout, project, tests), seconds: seconds() }
      } catch {
        results[index] = { status: 'unavailable', reason: 'nx-graph-failed', version, seconds: seconds() }
      }
    }
  } catch {
    // Keep npm/graph output, workspace paths and inherited diagnostics out of CI artifacts.
    for (const [index, result] of results.entries()) {
      if (!result) results[index] = { status: 'unavailable', reason, ...(version ? { version } : {}), seconds: seconds() }
    }
  } finally {
    if (workspace) {
      try { await rm(workspace, { recursive: true, force: true }) }
      catch { cleanupFailed = true }
    }
  }
  return cleanupFailed ? results.map(result => ({ ...result, cleanupFailed: true })) : results
}

export async function observeNx({ paths, ...options }) {
  const [result] = await observeNxBatch({ ...options, pathSets: [paths] })
  return result
}
