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
const uiSources = new Map(Object.entries({
  'src/pi-live-controller.ts': [],
  'src/pi-live-view.ts': [],
  'src/pi-live.css': [],
  'src/plugin-client.mjs': ['auto-refresh', 'plugin-state'],
  'src/plugin-state.mjs': ['auto-refresh', 'plugin-state'],
  'src/plugin.css': [],
  'src/plugin.html': [],
  'src/refresh-loop.mjs': ['auto-refresh', 'plugin-state', 'refresh-loop'],
  'src/topology-client.mjs': [],
  'src/topology-view.mjs': [],
  'src/topology.css': [],
  'src/topology.html': [],
  'src/topology.mjs': [],
  'src/workspace-labels.mjs': ['workspace-labels'],
}))
// Includes files read through stage, the asset inventory and preview, and the
// topology/client bundle loaded by tests, not just direct imports.
const uiTests = ['stage', 'topology', 'topology-client', 'topology-view']
const buildInputs = new Set(visualizerInputs)
const uiBuildInputs = new Set([
  'scripts/build-visualizer.mjs', ...visualizerInputs.filter(file => file.startsWith('vendor/')),
])
const baselinePath = 'test/fixtures/apple-silicon-baseline.json'
const fixtureConsumers = new Map([
  ['test/compile-topology-fixture.mjs', ['topology-client']],
  ['test/topology-client-fixture.mjs', ['topology-client']],
  ['test/refresh-clock.mjs', ['auto-refresh', 'refresh-loop']],
  [baselinePath, ['intel-mac', 'secrets']],
])
const fullPaths = new Set([
  '.gitattributes', '.gitignore', 'package.json', 'package-lock.json', 'orca-plugin.json', 'tsconfig.json',
  'docs/verification/intel-macos.json', 'test/ci-impact.test.mjs', 'test/ci.test.mjs',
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

export async function selectPrImpact({ base, head, expectedCheckout, checkout, tests, cwd, env,
  git = async args => new TextDecoder('utf-8', { fatal: true }).decode((await exec('git', ['--no-replace-objects', ...args], {
    cwd, env, encoding: 'buffer', timeout: 15000, maxBuffer: 4 * 1024 * 1024,
  })).stdout),
}) {
  const comparison = {
    base: isSha(base) ? base : null, head: isSha(head) ? head : null,
    expectedCheckout: isSha(expectedCheckout) ? expectedCheckout : null, checkout: isSha(checkout) ? checkout : null,
    mergeBase: null, ranges: [],
  }
  const paths = []
  const full = (reason, details) => ({ comparison, paths, reason, ...(details ? { details } : {}) })
  if (!comparison.base || !comparison.head || !comparison.expectedCheckout) return full('missing-or-invalid-pr-sha')
  if (checkout !== expectedCheckout) return full('checkout-revision-mismatch')
  try {
    if ((await git(['rev-parse', 'HEAD'])).trim() !== checkout) return full('checkout-revision-mismatch')
    if ((await git(['rev-parse', '--is-shallow-repository'])).trim() !== 'false') return full('shallow-history')
    for (const sha of new Set([base, head, checkout])) {
      if ((await git(['cat-file', '-t', sha]).catch(() => '')).trim() !== 'commit') return full('missing-pr-commit')
    }
    if (await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'])) return full('dirty-checkout')
    if (checkout !== head) {
      const parents = (await git(['rev-list', '--parents', '-n', '1', checkout])).trim().split(' ')
      if (parents.length !== 3 || parents[0] !== checkout || parents[1] !== base || parents[2] !== head) return full('unverified-merge-checkout')
    }
    const mergeBases = (await git(['merge-base', '--all', base, head]).catch(() => '')).trim().split('\n')
    if (mergeBases.length !== 1 || !isSha(mergeBases[0])) return full('no-unique-merge-base')
    comparison.mergeBase = mergeBases[0]
    comparison.ranges.push({ from: comparison.mergeBase, to: head })
    // Include both the PR changes and the changes in the actual merge tree (e.g. conflict resolutions).
    if (checkout !== head) comparison.ranges.push({ from: base, to: checkout })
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
    const selected = new Set(['language']) // Reads all repository-owned text and filenames.
    let ui = false, packaging = false
    for (const { file, sha } of changed) {
      if (baseline.has(file)) selected.add('intel-mac')
      if (file === 'AGENTS.md') continue
      if (packagedDocs.has(file)) {
        packaging = true
        selected.add('stage')
      } else if (fixtureConsumers.has(file)) {
        for (const test of fixtureConsumers.get(file)) selected.add(test)
      } else if (uiSources.has(file) || uiBuildInputs.has(file) || file.startsWith(assetPrefix)) {
        if (file.startsWith(assetPrefix) && file !== `${assetPrefix}assets.json`) {
          if (!inventories.has(sha)) inventories.set(sha, readInventory(await git(['show', `${sha}:${assetPrefix}assets.json`]), true))
          if (!inventories.get(sha).has(file.slice(assetPrefix.length))) return full('uninventoried-visualizer-asset', [file])
        }
        ui = true
        for (const test of [...uiTests, ...(uiSources.get(file) ?? [])]) selected.add(test)
      } else return full('unclassified-path', [file])
    }
    const selectedTests = sorted([...selected].map(name => `test/${name}.test.mjs`))
    const missingTests = selectedTests.filter(file => !tests.includes(file))
    if (missingTests.length) return full('missing-mapped-test', missingTests)
    return { comparison, paths, tests: selectedTests, ui, packaging }
  } catch {
    // Do not echo arbitrary Git stderr, manifest contents, or inherited environment into CI artifacts.
    return full('selector-error')
  }
}
