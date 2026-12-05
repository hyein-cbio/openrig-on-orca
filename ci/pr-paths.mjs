import { execFile } from 'node:child_process'
import { promisify, TextDecoder } from 'node:util'
import { visualizerInputs } from '../scripts/visualizer-inputs.mjs'

const exec = promisify(execFile)
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const isPath = value => typeof value === 'string' && !/[\x00-\x1f\x7f\\]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..')
const sorted = values => [...new Set(values)].sort()

// Exact prose and static media allowlist. New docs, examples and evidence need review, not a glob.
const packagedDocs = new Set([
  'README.md', 'SPEC.md', 'SECURITY.md', 'LICENSE', 'docs/CI.md', 'docs/FX-LIVE-AGENT.md',
  'docs/INTEL-CI.md', 'docs/INTEL-MAC.md', 'docs/RELEASING.md', 'docs/TESTING.md',
  'docs/images/intel-macos-dashboard.png', 'docs/images/intel-macos-preparation.png',
])

// Narrow UI scope is the intersection of this reviewed list and the build inventory.
// Other src files (including shared build inputs like pods, report-preview, seat-tasks
// and example-story) affect worker/runtime behavior and must run the full live matrix lanes.
const uiSources = new Set([
  'src/pi-live-controller.ts', 'src/pi-live-view.ts', 'src/pi-live.css', 'src/plugin-client.mjs',
  'src/plugin-state.mjs', 'src/plugin.css', 'src/plugin.html', 'src/refresh-loop.mjs', 'src/topology-client.mjs',
  'src/topology-view.mjs', 'src/topology.css', 'src/topology.html', 'src/topology.mjs', 'src/workspace-labels.mjs',
])
const buildInputs = new Set(visualizerInputs)
const uiBuildInputs = new Set([
  'scripts/build-visualizer.mjs', ...visualizerInputs.filter(file => file.startsWith('vendor/')),
])
const baselinePath = 'test/fixtures/apple-silicon-baseline.json'
const reviewedFixtures = new Set([
  'test/compile-topology-fixture.mjs', 'test/topology-client-fixture.mjs', 'test/refresh-clock.mjs', baselinePath,
])
const fullPaths = new Set([
  '.gitattributes', '.gitignore', 'package.json', 'package-lock.json', 'orca-plugin.json', 'tsconfig.json',
  'docs/verification/intel-macos.json', 'test/ci-impact.test.mjs', 'test/ci-nx.test.mjs', 'test/ci.test.mjs',
])
const assetPrefix = 'src/visualizer/'

function parseChanges(output) {
  if (!output) return []
  const fields = output.split('\0')
  if (fields.pop() !== '') throw new Error('Truncated diff')
  const changes = []
  for (let i = 0; i < fields.length;) {
    const header = /^:([0-7]{6}) ([0-7]{6}) [a-f0-9]+ [a-f0-9]+ ([ADM]|[RC]\d{1,3})$/.exec(fields[i++])
    if (!header) throw new Error('Unrecognized diff record')
    const [, oldMode, newMode, code] = header
    const status = code[0]
    const count = 'RC'.includes(status) ? 2 : 1
    const paths = fields.slice(i, i + count)
    i += count
    if (paths.length !== count || !paths.every(isPath)) throw new Error('Invalid diff path')
    changes.push({ status, oldMode, newMode, paths })
  }
  return changes
}

function readInventory(json, list) {
  const manifest = JSON.parse(json)
  if (!manifest?.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files) !== list) throw new Error('Invalid manifest')
  const files = list ? manifest.files.map(file => file.path) : Object.keys(manifest.files)
  if (!files.length || !files.every(isPath) || new Set(files).size !== files.length ||
      (list && manifest.producer !== 'openrig-topology-assets-v1') ||
      (!list && !Object.values(manifest.files).every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))) throw new Error('Invalid inventory')
  return new Set(files)
}

export async function readPrPaths({ base, head, expectedCheckout, checkout, ...options }) {
  const comparison = {
    base: isSha(base) ? base : null, head: isSha(head) ? head : null,
    expectedCheckout: isSha(expectedCheckout) ? expectedCheckout : null, checkout: isSha(checkout) ? checkout : null,
    mergeBase: null, ranges: [],
  }
  if (!comparison.base || !comparison.head || !comparison.expectedCheckout) return { comparison, paths: [], reason: 'missing-or-invalid-pr-sha' }
  if (checkout !== expectedCheckout) return { comparison, paths: [], reason: 'checkout-revision-mismatch' }
  return readComparisonPaths({ ...options, comparison, commits: [base, head, checkout], missingCommit: 'missing-pr-commit', pathError: 'pr-path-error',
    async resolveRanges(git) {
      if (checkout !== head) {
        const parents = (await git(['rev-list', '--parents', '-n', '1', checkout])).trim().split(' ')
        if (parents.length !== 3 || parents[0] !== checkout || parents[1] !== base || parents[2] !== head) return 'unverified-merge-checkout'
      }
      const mergeBases = (await git(['merge-base', '--all', base, head]).catch(() => '')).trim().split('\n')
      if (mergeBases.length !== 1 || !isSha(mergeBases[0])) return 'no-unique-merge-base'
      comparison.mergeBase = mergeBases[0]
      comparison.ranges.push({ from: comparison.mergeBase, to: head })
      // Include the actual merge tree as well (e.g. conflict resolutions).
      if (checkout !== head) comparison.ranges.push({ from: base, to: checkout })
    },
  })
}

export async function readIntelPaths({ base, target, checkout, ...options }) {
  const comparison = { base: isSha(base) ? base : null, target: isSha(target) ? target : null,
    checkout: isSha(checkout) ? checkout : null, ranges: [] }
  if (!comparison.target || checkout !== target) return { comparison, paths: [], reason: 'checkout-revision-mismatch' }
  if (!comparison.base) return { comparison, paths: [], reason: base ? 'invalid-base-sha' : 'missing-base-sha' }
  return readComparisonPaths({ ...options, comparison, commits: [base, target], missingCommit: 'missing-comparison-commit', pathError: 'intel-path-error',
    async resolveRanges(git) {
      // Unlike a PR, a manual comparison must use the supplied base itself, not a merge base.
      try { await git(['merge-base', '--is-ancestor', base, target]) }
      catch { return 'base-not-verified-ancestor' }
      comparison.ranges.push({ from: base, to: target })
    },
  })
}

async function readComparisonPaths({ comparison, commits, missingCommit, pathError, resolveRanges, cwd, env,
  git = async args => new TextDecoder('utf-8', { fatal: true }).decode((await exec('git', ['--no-replace-objects', ...args], {
    cwd, env, encoding: 'buffer', timeout: 15000, maxBuffer: 4 * 1024 * 1024,
  })).stdout),
}) {
  const { checkout } = comparison
  const paths = []
  const full = (reason, details) => ({ comparison, paths, reason, ...(details ? { details } : {}) })
  try {
    if ((await git(['rev-parse', 'HEAD'])).trim() !== checkout) return full('checkout-revision-mismatch')
    if ((await git(['rev-parse', '--is-shallow-repository'])).trim() !== 'false') return full('shallow-history')
    for (const sha of new Set(commits)) {
      if ((await git(['cat-file', '-t', sha]).catch(() => '')).trim() !== 'commit') return full(missingCommit)
    }
    if (await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'])) return full('dirty-checkout')
    const rangeError = await resolveRanges(git)
    if (rangeError) return full(rangeError)
    const changed = []
    for (const { from, to } of comparison.ranges) {
      const records = parseChanges(await git(['diff', '--raw', '-z', '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=none', '--find-renames', from, to, '--']))
      for (const { status, oldMode, newMode, paths: recordPaths } of records) {
        if (status !== 'A') changed.push({ file: recordPaths[0], sha: from, mode: oldMode })
        if (status !== 'D') changed.push({ file: recordPaths.at(-1), sha: to, mode: newMode })
      }
    }
    paths.push(...sorted(changed.map(change => change.file)))
    if (!paths.length) return full('empty-diff')
    const mandatory = paths.filter(file => fullPaths.has(file) || /^(?:ci|\.circleci|\.github|managed-runtime)\//.test(file) ||
      (file.startsWith('scripts/') && !uiBuildInputs.has(file)) ||
      (file.startsWith('src/') && !file.startsWith(assetPrefix) && !(buildInputs.has(file) && uiSources.has(file))))
    if (mandatory.length) return full('full-validation-path', mandatory)
    if (changed.some(change => change.mode !== '100644')) return full('non-standard-file-mode')

    const baseline = readInventory(await git(['show', `${checkout}:${baselinePath}`]), false)
    const inventories = new Map()
    // These scopes can reject an incomplete graph; they never add tests or choose execution steps.
    const scopes = { shippedDocs: false, visualizer: false, sharedBaseline: false }
    for (const { file, sha } of changed) {
      if (baseline.has(file) || file === baselinePath) scopes.sharedBaseline = true
      if (file === 'AGENTS.md' || reviewedFixtures.has(file)) continue
      if (packagedDocs.has(file)) {
        scopes.shippedDocs = true
      } else if (uiSources.has(file) || uiBuildInputs.has(file) || file.startsWith(assetPrefix)) {
        if (file.startsWith(assetPrefix) && file !== `${assetPrefix}assets.json`) {
          if (!inventories.has(sha)) inventories.set(sha, readInventory(await git(['show', `${sha}:${assetPrefix}assets.json`]), true))
          if (!inventories.get(sha).has(file.slice(assetPrefix.length))) return full('uninventoried-visualizer-asset', [file])
        }
        scopes.visualizer = true
      } else return full('unclassified-path', [file])
    }
    return { comparison, paths, scopes }
  } catch {
    // Do not echo arbitrary Git stderr, manifest contents, or inherited environment into CI artifacts.
    return full(pathError)
  }
}
