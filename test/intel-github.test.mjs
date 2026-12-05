import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { cancelChild, dispatchIntel, githubApi, validateRequest, QUEUE_MS, EXECUTION_MS, JOB, WORKER, WORKER_NAME } from '../ci/intel/github-dispatch.mjs'
const exec = promisify(execFile)
const dispatchScript = fileURLToPath(new URL('../ci/intel/github-dispatch.mjs', import.meta.url))

const request = { repo: 'owner/project', ref: 'refs/heads/main', sha: 'a'.repeat(40), requestId: '100-1', parentId: '100' }
const requiredLabels = ['self-hosted', 'macOS', 'X64', 'intel-mac-lab']
function fixture(options = {}) {
  let clock = 0, phase = options.hang ? 1 : 0, cancelled = false, runReads = 0
  const calls = []
  const state = () => options.offline ? 0 : Math.min(phase, 2)
  const run = () => ({ id: 200, event: 'workflow_dispatch', head_sha: options.refDrift ? 'b'.repeat(40) : request.sha,
    path: options.wrongPath ? '.github/workflows/unrelated.yml' : '.github/workflows/' + WORKER,
    display_title: options.wrongIdentity ? 'Another request' : runReads <= (options.placeholderReads || 0) ? WORKER_NAME : WORKER_NAME + ' ' + request.requestId,
    status: cancelled ? 'completed' : ['in_progress', 'in_progress', 'completed'][state()],
    conclusion: cancelled ? 'cancelled' : state() === 2 ? options.failed ? 'failure' : 'success' : null })
  return { calls, now: () => clock, elapsed: () => clock,
    delay: async ms => { clock += ms },
    api: async (method, route, body) => {
      calls.push({ method, route, body })
      if (route.endsWith('/dispatches')) return options.noId ? null : { workflow_run_id: 200 }
      if (method === 'POST' && route.endsWith('/force-cancel')) { if (!options.neverCancel) cancelled = true; return null }
      if (method === 'POST' && route.endsWith('/cancel')) { if (!options.forceCancel && !options.neverCancel) cancelled = true; return null }
      if (route.includes('/jobs?')) {
        if (options.apiFailure) throw new Error('GitHub API GET failed with HTTP 403')
        const current = state()
        const value = { total_count: 1, jobs: [{ name: JOB, status: ['queued', 'in_progress', 'completed'][current],
          conclusion: current === 2 ? options.failed ? 'failure' : 'success' : null,
          runner_id: current ? 7 : 0, runner_name: current ? 'lab-runner' : null,
          labels: options.wrongLabels ? ['self-hosted', 'macOS', 'ARM64'] : requiredLabels }] }
        if (!options.offline && !options.hang) phase++
        return value
      }
      runReads++
      if (runReads <= (options.notFoundReads || 0)) throw Object.assign(new Error('GitHub API GET failed with HTTP 404'), { status: 404 })
      return run()
    }
  }
}
const runFixture = (f, options = {}) => dispatchIntel(request, { ...f, queueMs: 20, executionMs: 30, pollMs: 10, ...options })

test('Intel GitHub controller requires exact identities and never dispatches malformed source', async () => {
  assert.equal(QUEUE_MS, 120000); assert.equal(EXECUTION_MS, 1800000)
  for (const changed of [{ repo: '../wrong' }, { sha: 'main' }, { requestId: 'wrong' }, { ref: 'main' }, { parentId: '' }]) {
    const f = fixture()
    await assert.rejects(dispatchIntel({ ...request, ...changed }, f), /Invalid/)
    assert.equal(f.calls.length, 0)
  }
})

test('offline or busy lab fails within a bounded queue wait even when the workflow says in_progress', async () => {
  const f = fixture({ offline: true })
  await assert.rejects(runFixture(f), /did not accept/)
  assert.equal(f.elapsed(), 20)
  assert.equal(f.calls.filter(c => c.route.endsWith('/dispatches')).length, 1)
  assert.equal(f.calls.filter(c => c.route.endsWith('/cancel')).length, 1)
})

test('Intel controller passes only a completed successful job claimed by the exact labelled runner', async () => {
  const f = fixture(), records = []
  const result = await runFixture(f, { onChild: async state => records.push(state) })
  assert.deepEqual(result, { childRunId: 200, conclusion: 'success', runner: 'lab-runner' })
  assert.equal(records[0].id, 200)
  const dispatch = f.calls[0]
  assert.equal(dispatch.route, '/actions/workflows/' + WORKER + '/dispatches')
  assert.deepEqual(dispatch.body.inputs, { request_id: request.requestId, source_sha: request.sha })
  assert.equal(f.calls.some(c => c.route.endsWith('/cancel')), false)
})

test('controller forwards exact source and optional comparison SHA without forwarding malformed input', async () => {
  const base = 'b'.repeat(40)
  for (const [baseSha, expected] of [[base, base], ['main\nignored', 'invalid']]) {
    const f = fixture(), records = []
    await dispatchIntel({ ...request, baseSha }, { ...f, onChild: state => records.push(state) })
    assert.deepEqual(f.calls[0].body.inputs, { request_id: request.requestId, source_sha: request.sha, base_sha: expected })
    assert.equal(records[0].baseSha, expected)
  }
})

test('newly dispatched metadata may briefly return 404 and the unevaluated workflow title', async () => {
  const f = fixture({ notFoundReads: 1, placeholderReads: 3 })
  const result = await runFixture(f, { queueMs: 120000 })
  assert.equal(result.conclusion, 'success')
  assert.equal(f.calls.filter(c => c.route.endsWith('/dispatches')).length, 1)
  assert.equal(f.elapsed(), 6020)
  assert.equal(f.calls.findIndex(c => c.route.includes('/jobs?')), 5)
})

test('cleanup also waits for published metadata before cancelling only its exact child', async () => {
  const f = fixture({ notFoundReads: 1, placeholderReads: 2, offline: true })
  await cancelChild(f.api, { ...request, id: 200 }, f)
  assert.equal(f.elapsed(), 4000)
  assert.equal(f.calls.filter(c => c.route.endsWith('/cancel')).length, 1)
})

test('publication waits are bounded and a placeholder alone is never accepted as identity proof', async () => {
  for (const options of [{ notFoundReads: Infinity }, { placeholderReads: Infinity }]) {
    const f = fixture(options)
    await assert.rejects(runFixture(f, { queueMs: 120000 }), /metadata did not become verifiable/)
    assert.equal(f.elapsed(), 36000) // Separate bounded monitoring and cleanup reads.
    assert.equal(f.calls.filter(c => c.route.endsWith('/dispatches')).length, 1)
    assert.equal(f.calls.some(c => c.route.includes('/jobs?') || c.route.endsWith('/cancel')), false)
  }
})

test('hanging Intel execution is cancelled and reported as failure rather than success or fallback', async () => {
  const f = fixture({ hang: true })
  await assert.rejects(runFixture(f), /execution exceeded/)
  assert.equal(f.elapsed(), 30)
  assert.ok(f.calls.some(c => c.route.endsWith('/cancel')))
})

test('wrong labels, failed workload and API errors fail closed', async () => {
  for (const options of [{ wrongLabels: true }, { failed: true }, { apiFailure: true }]) {
    const f = fixture(options)
    await assert.rejects(runFixture(f), /did not pass|HTTP 403/)
  }
})

test('a moved ref is a failure and its known dispatched child is still cancelled', async () => {
  const f = fixture({ refDrift: true })
  await assert.rejects(runFixture(f), /identity\/source mismatch/)
  assert.ok(f.calls.some(c => c.route.endsWith('/cancel')))
})

test('unrelated child identity or workflow path is never retried or cancelled by guessing', async () => {
  for (const options of [{ wrongIdentity: true }, { wrongPath: true }]) {
    const f = fixture(options)
    await assert.rejects(runFixture(f), /identity\/source mismatch/)
    assert.equal(f.elapsed(), 0)
    assert.equal(f.calls.some(c => c.route.endsWith('/cancel')), false)
  }
})

test('an unresponsive cancellation is force-cancelled; unverifiable cancellation remains a failure', async () => {
  const force = fixture({ offline: true, forceCancel: true })
  await assert.rejects(runFixture(force), /did not accept/)
  assert.ok(force.calls.some(c => c.route.endsWith('/force-cancel')))
  const stuck = fixture({ offline: true, neverCancel: true })
  await assert.rejects(runFixture(stuck), /cancellation remains unverified/)
})

test('ambiguous dispatch is never automatically repeated', async () => {
  const f = fixture({ noId: true })
  await assert.rejects(runFixture(f), /Do not redispatch automatically/)
  assert.equal(f.calls.length, 1)
})

test('GitHub API uses the direct child-ID version, bounded requests and no token-bearing diagnostics', async () => {
  let captured
  const api = githubApi(request.repo, 'private-token-fixture', async (url, options) => {
    captured = { url, options }
    return new Response(JSON.stringify({ workflow_run_id: 200 }), { status: 200 })
  })
  assert.equal((await api('POST', '/actions/workflows/worker.yml/dispatches', {})).workflow_run_id, 200)
  assert.equal(captured.options.headers['X-GitHub-Api-Version'], '2026-03-10')
  assert.equal(captured.options.redirect, 'error')
  assert.ok(captured.options.signal instanceof AbortSignal)
  const failed = githubApi(request.repo, 'private-token-fixture', async () => new Response('private response fixture', { status: 403 }))
  await assert.rejects(failed('GET', '/actions/runs/200'), error => {
    assert.equal(error.message, 'GitHub API GET failed with HTTP 403')
    assert.doesNotMatch(error.message, /private/)
    return true
  })
  assert.throws(() => githubApi(request.repo, ''), /Missing/)
})

test('manual workflows keep Intel lab permissions isolated and include a hosted watchdog with cleanup', async () => {
  const controller = await readFile(new URL('../.github/workflows/intel-mac-test.yml', import.meta.url), 'utf8')
  const worker = await readFile(new URL('../.github/workflows/intel-mac-worker.yml', import.meta.url), 'utf8')
  assert.equal(controller.split('\n')[0], 'name: Intel Mac CI')
  assert.equal(worker.split('\n')[0], 'name: ' + WORKER_NAME)
  assert.equal(worker.split('\n')[1], 'run-name: ' + WORKER_NAME + ' ${{ inputs.request_id }}')
  for (const source of [controller, worker]) {
    assert.match(source, /workflow_dispatch:/)
    assert.doesNotMatch(source, /pull_request|pull_request_target|schedule:|push:/)
    for (const action of source.matchAll(/uses: (actions\/[^\s]+)@([^\s]+)/g)) assert.match(action[2], /^[a-f0-9]{40}$/)
    assert.match(source, /persist-credentials: false/)
  }
  assert.match(controller, /runs-on: ubuntu-latest/)
  assert.match(controller, /actions: write/)
  assert.match(controller, /if: always\(\)/)
  assert.match(controller, /github-dispatch.mjs --cleanup/)
  assert.match(worker, /runs-on: \[self-hosted, macOS, X64, intel-mac-lab\]/)
  assert.match(worker, /timeout-minutes: 30/)
  assert.doesNotMatch(worker, /actions: write|secrets\./)
  assert.match(controller, /OPENRIG_INTEL_BASE_SHA: \$\{\{ inputs.base_sha \}\}/)
  assert.match(worker, /ref: \$\{\{ inputs.source_sha \}\}/)
  assert.match(worker, /fetch-depth: \$\{\{ inputs.base_sha != '' && '0' \|\| '1' \}\}/)
  assert.match(worker, /if: steps.source.outcome == 'failure' && inputs.base_sha != ''/)
  assert.match(worker, /OPENRIG_INTEL_HISTORY_FAILED: \$\{\{ steps.source.outcome == 'failure' \}\}/)
  assert.match(worker, /test "\$\(git rev-parse HEAD\)" = "\$EXPECTED_SHA"/)
  assert.match(worker, /OPENRIG_INTEL_TARGET_SHA: \$\{\{ inputs.source_sha \}\}/)
  assert.match(worker, /OPENRIG_INTEL_BASE_SHA: \$\{\{ inputs.base_sha \}\}/)
  assert.match(worker, /ci\/intel\/run-ci.mjs --suite orca/)
})

test('validateRequest accepts tags and rejects traversal segments, control characters, uppercase SHAs and invalid deadlines', async () => {
  assert.doesNotThrow(() => validateRequest({ ...request, ref: 'refs/tags/v1.4.258' }))
  for (const bad of [
    { repo: './project' },
    { repo: 'owner/..' },
    { repo: 'owner only' },
    { ref: 'refs/heads/main\n' },
    { ref: 'refs/heads/main\0' },
    { ref: 'refs/pull/1/head' },
    { sha: 'A'.repeat(40) },
    { parentId: 'abc' }
  ]) {
    assert.throws(() => validateRequest({ ...request, ...bad }), /Invalid/)
  }

  for (const deadlines of [{ queueMs: 0 }, { executionMs: -1 }, { pollMs: Number.NaN }, { queueMs: Infinity }]) {
    const f = fixture()
    await assert.rejects(dispatchIntel(request, { ...f, ...deadlines }), /Invalid controller deadlines/)
    assert.equal(f.calls.length, 0)
  }
})

test('dispatchIntel rejects unsafe child IDs, ambiguous jobs and unclaimed successful completions', async () => {
  for (const badId of [Number(request.parentId), 0, -5, 1.5]) {
    const calls = []
    await assert.rejects(dispatchIntel(request, {
      api: async (method, route, body) => { calls.push({ method, route, body }); return { workflow_run_id: badId } },
      now: () => 0, delay: async () => {}
    }), /no safe child ID/)
    assert.equal(calls.length, 1)
  }

  for (const jobsPayload of [
    { total_count: 2, jobs: [{ name: JOB, status: 'in_progress' }, { name: JOB, status: 'in_progress' }] },
    { total_count: 101, jobs: [{ name: JOB, status: 'in_progress' }] }
  ]) {
    let cancelled = false
    const calls = []
    await assert.rejects(dispatchIntel(request, {
      now: () => 0, delay: async () => {}, queueMs: 20, executionMs: 30, pollMs: 10,
      api: async (method, route) => {
        calls.push({ method, route })
        if (route.endsWith('/dispatches')) return { workflow_run_id: 200 }
        if (route.endsWith('/cancel')) { cancelled = true; return null }
        if (route.includes('/jobs?')) return jobsPayload
        return {
          id: 200, event: 'workflow_dispatch', head_sha: request.sha,
          path: '.github/workflows/' + WORKER, display_title: WORKER_NAME + ' ' + request.requestId,
          status: cancelled ? 'completed' : 'in_progress', conclusion: cancelled ? 'cancelled' : null
        }
      }
    }), /Worker job identity is ambiguous/)
    assert.ok(calls.some(c => c.route.endsWith('/cancel')))
  }

  for (const unclaimedJob of [
    null,
    { name: JOB, status: 'completed', conclusion: 'skipped', runner_id: 7, runner_name: 'lab-runner', labels: requiredLabels },
    { name: JOB, status: 'completed', conclusion: 'success', runner_id: 0, runner_name: '', labels: requiredLabels }
  ]) {
    const calls = []
    await assert.rejects(dispatchIntel(request, {
      now: () => 0, delay: async () => {}, queueMs: 20, executionMs: 30, pollMs: 10,
      api: async (method, route) => {
        calls.push({ method, route })
        if (route.endsWith('/dispatches')) return { workflow_run_id: 200 }
        if (route.includes('/jobs?')) return { total_count: unclaimedJob ? 1 : 0, jobs: unclaimedJob ? [unclaimedJob] : [] }
        return {
          id: 200, event: 'workflow_dispatch', head_sha: request.sha,
          path: '.github/workflows/' + WORKER, display_title: WORKER_NAME + ' ' + request.requestId,
          status: 'completed', conclusion: 'success'
        }
      }
    }), /did not pass on the required labelled runner/)
    assert.equal(calls.some(c => c.route.endsWith('/cancel')), false)
  }
})

test('cancelChild skips already-completed runs, tolerates HTTP 409 conflicts and fails fast on non-404 or mismatched runs', async () => {
  const completedCalls = []
  await cancelChild(async (method, route) => {
    completedCalls.push({ method, route })
    return {
      id: 200, event: 'workflow_dispatch', head_sha: request.sha,
      path: '.github/workflows/' + WORKER, display_title: WORKER_NAME + ' ' + request.requestId,
      status: 'completed', conclusion: 'cancelled'
    }
  }, { ...request, id: 200 }, { delay: async () => {} })
  assert.equal(completedCalls.some(c => c.method === 'POST'), false)

  let reads = 0
  const conflictCalls = []
  await cancelChild(async (method, route) => {
    conflictCalls.push({ method, route })
    if (method === 'POST') throw Object.assign(new Error('HTTP 409'), { status: 409 })
    reads++
    return {
      id: 200, event: 'workflow_dispatch', head_sha: request.sha,
      path: '.github/workflows/' + WORKER, display_title: WORKER_NAME + ' ' + request.requestId,
      status: reads >= 5 ? 'completed' : 'in_progress', conclusion: reads >= 5 ? 'cancelled' : null
    }
  }, { ...request, id: 200 }, { delay: async () => {} })
  assert.ok(conflictCalls.some(c => c.route.endsWith('/cancel')))
  assert.ok(conflictCalls.some(c => c.route.endsWith('/force-cancel')))

  let serverErrors = 0
  await assert.rejects(cancelChild(async () => {
    serverErrors++
    throw Object.assign(new Error('HTTP 500'), { status: 500 })
  }, { ...request, id: 200 }, { delay: async () => assert.fail('non-404 error must not sleep/retry') }), /HTTP 500/)
  assert.equal(serverErrors, 1)

  for (const badRun of [
    { id: Number(request.parentId), event: 'workflow_dispatch' },
    { id: 200, event: 'push' }
  ]) {
    await assert.rejects(cancelChild(async () => ({
      ...badRun, head_sha: request.sha, path: '.github/workflows/' + WORKER,
      display_title: WORKER_NAME + ' ' + request.requestId, status: 'in_progress'
    }), { ...request, id: 200 }, { delay: async () => {} }), /identity\/source mismatch/)
  }
})

test('githubApi handles 204 responses, GET without body and invalid repo names; CLI cleanup guards ownership', async t => {
  assert.throws(() => githubApi('../bad', 'token'), /Invalid repository identity/)
  let capturedGet
  const api = githubApi(request.repo, 'token-fixture', async (url, options) => {
    capturedGet = { url, options }
    return new Response(null, { status: 204 })
  })
  assert.equal(await api('GET', '/actions/runs/200'), null)
  assert.equal('body' in capturedGet.options, false)

  const work = await mkdtemp(path.join(tmpdir(), 'intel-dispatch-cli-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const env = {
    PATH: process.env.PATH,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: request.repo,
    GITHUB_REF: request.ref,
    GITHUB_SHA: request.sha,
    GITHUB_RUN_ID: request.parentId,
    GITHUB_RUN_ATTEMPT: '1',
    GH_TOKEN: 'unused-token'
  }

  await assert.rejects(exec(process.execPath, [dispatchScript, '--unknown'], { cwd: work, env }), error => {
    assert.match(String(error.stderr), /Only --cleanup is supported/)
    return true
  })

  await assert.rejects(exec(process.execPath, [dispatchScript], { cwd: work, env: { ...env, GITHUB_EVENT_NAME: 'push' } }), error => {
    assert.match(String(error.stderr), /requires workflow_dispatch/)
    return true
  })

  // Missing child.json during --cleanup is a clean no-op without any network request.
  const noop = await exec(process.execPath, [dispatchScript, '--cleanup'], { cwd: work, env })
  assert.equal(noop.stdout, '')

  const stateDir = path.join(work, 'ci-results', 'intel-dispatch')
  await mkdir(stateDir, { recursive: true })
  await writeFile(path.join(stateDir, 'child.json'), JSON.stringify({ ...request, parentId: '999', id: 200 }))
  await assert.rejects(exec(process.execPath, [dispatchScript, '--cleanup'], { cwd: work, env }), error => {
    assert.match(String(error.stderr), /Unowned child record; no cancellation attempted/)
    return true
  })
})
