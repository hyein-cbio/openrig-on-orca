import { selectAffected } from '../nx/affected.mjs'
import { readIntelPaths } from '../pr-paths.mjs'

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) ? value : null

function plannedSteps({ live, packaging, incremental }) {
  return [
    'source-secrets',
    ...(live ? ['tmux-preflight'] : []),
    'dependencies', 'core-tests',
    ...(packaging ? ['orca-version'] : []),
    ...(live ? ['orca-types', 'typecheck', incremental ? 'plugin-worker-tests' : 'plugin-tests', 'plugin-check'] : []),
    ...(packaging ? ['stage', 'inspect'] : []),
    ...(live ? ['sandbox'] : []),
    'tracked-clean',
  ]
}

export async function planIntelCi({ suite, tests, checkout, cwd, env, metadata = process.env,
  readPaths = readIntelPaths, affected,
}) {
  const manual = metadata.GITHUB_EVENT_NAME === 'workflow_dispatch'
  const base = manual ? metadata.OPENRIG_INTEL_BASE_SHA : null
  const target = manual ? metadata.OPENRIG_INTEL_TARGET_SHA : checkout
  const comparison = { base: sha(base), target: sha(target), checkout: sha(checkout), ranges: [] }
  let impact = { comparison, paths: [] }, nx = null, fallbackReason
  if (manual && (!comparison.target || target !== checkout)) fallbackReason = 'checkout-revision-mismatch'
  else if (!manual || suite !== 'orca') fallbackReason = 'not-manual-intel-orca'
  else if (comparison.base && metadata.OPENRIG_INTEL_HISTORY_FAILED === 'true') fallbackReason = 'comparison-history-unavailable'
  else {
    try {
      impact = await readPaths({ base, target, checkout, cwd, env })
      const result = await selectAffected(impact, { tests, cwd, env, affected })
      nx = result.nx ?? null
      fallbackReason = result.fallbackReason
    } catch { fallbackReason = 'intel-path-error' }
  }
  const incremental = fallbackReason === null
  const live = incremental ? nx.targets.includes('check-orca-live') : suite === 'orca'
  const packaging = live || (incremental && nx.targets.includes('check-shipped-docs'))
  return {
    method: 'nx', mode: incremental ? 'affected' : 'full', comparison: impact.comparison, paths: impact.paths,
    ...(impact.details ? { details: impact.details } : {}), fallbackReason, nx,
    planned: { tests: incremental ? nx.tests : tests, steps: plannedSteps({ live, packaging, incremental }) },
  }
}
