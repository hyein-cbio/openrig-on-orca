import { execFile } from 'node:child_process'
import { appendFile, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { cleanCiEnvironment } from '../../scripts/ci-support.mjs'
import { observeNxBatch } from './observe.mjs'

const exec = promisify(execFile)
const baseline = 'test/fixtures/apple-silicon-baseline.json'
const fixtures = [
  { name: 'docs-only', paths: ['README.md'] },
  { name: 'visualizer-only', paths: ['src/plugin.css'] },
  { name: 'docs-and-visualizer', paths: ['README.md', 'src/plugin.css'] },
]

async function syntheticPrPlans({ cwd, env, plan, ...cell }) {
  const fixture = await mkdtemp(path.join(tmpdir(), 'openrig-nx-parity-'))
  const fixtureEnv = { ...cleanCiEnvironment(env ?? process.env), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = async (...args) => (await exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Nx parity fixture', '-c', 'user.email=nx-parity@example.invalid', ...args], {
    cwd: fixture, env: fixtureEnv, timeout: 15000,
  })).stdout.trim()
  try {
    // Only these reviewed inputs are copied. No repository history or runtime state is modified.
    for (const file of [baseline, ...fixtures.at(-1).paths]) {
      const target = path.join(fixture, file)
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(path.join(cwd, file), target)
    }
    await git('init', '-q', '--template=')
    await git('add', '-A')
    await git('commit', '-qm', 'Nx parity fixture base')
    const base = await git('rev-parse', 'HEAD')
    const plans = []
    for (const { name, paths } of fixtures) {
      await git('reset', '--hard', base)
      for (const file of paths) await appendFile(path.join(fixture, file), '\n/* Nx parity fixture edit */\n')
      await git('commit', '-qam', `Nx parity fixture: ${name}`)
      const head = await git('rev-parse', 'HEAD')
      const selection = await plan({ ...cell, cwd: fixture, env: fixtureEnv, checkout: head, metadata: {
        OPENRIG_CI_EVENT: 'pull_request', OPENRIG_CI_PR_MODE: 'observe', OPENRIG_CI_PR_BASE: base,
        OPENRIG_CI_PR_HEAD: head, OPENRIG_CI_CHECKOUT: head,
      } })
      plans.push({ name, paths, selection })
    }
    return plans
  } finally { await rm(fixture, { recursive: true, force: true }) }
}

// A main push remains a full run. This probe compares both planners on explicit synthetic PRs,
// so even a push that changes CI configuration can produce comparable hosted evidence.
export async function probeNxParity({ cwd, env, plan, compare, observeBatch = observeNxBatch, ...cell }) {
  const scope = 'synthetic-pr'
  try {
    const plans = await syntheticPrPlans({ ...cell, cwd, env, plan })
    const isComparable = ({ paths, selection }) => !selection.fallbackReason &&
      paths.length === selection.paths?.length && paths.every((file, index) => file === selection.paths[index])
    const pathSets = plans.filter(isComparable).map(({ selection }) => selection.paths)
    const graphs = pathSets.length ? await observeBatch({ pathSets, tests: cell.tests, cwd, env }) : []
    const cases = []
    let index = 0
    for (const entry of plans) {
      const { name, paths, selection } = entry
      if (!isComparable(entry)) {
        cases.push({ name, paths, status: 'unavailable', reason: selection.fallbackReason ?? 'nx-parity-path-mismatch' })
        continue
      }
      const graph = graphs[index++]
      const nx = await compare({ ...cell, cwd, env, selection, observe: async () => graph })
      const status = nx?.status !== 'compared' || nx.cleanupFailed ? 'unavailable'
        : [...Object.values(nx.missingFromNx), ...Object.values(nx.additionalInNx)].some(values => values.length) ? 'different' : 'match'
      cases.push({ name, paths, status, legacy: selection.selected, nx })
    }
    const status = cases.some(entry => entry.status === 'unavailable') ? 'unavailable'
      : cases.some(entry => entry.status === 'different') ? 'different' : 'match'
    return { scope, status, cases }
  } catch {
    return { scope, status: 'unavailable', reason: 'nx-parity-probe-failed' }
  }
}
