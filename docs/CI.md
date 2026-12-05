# CircleCI macOS and ordinary local tests

## Two distinct test paths

Ordinary core tests use Node and Git for publication-policy fixtures, not CircleCI, Orca, tmux or an agent login:

```sh
node --test test/*.test.mjs
```

Worker tests additionally use the installed Orca's own test kit:

```sh
orca plugin types . --json
./node_modules/.bin/tsc --noEmit -p .
orca plugin test . --json
orca plugin check . --json
```

CircleCI runs these gates on managed macOS VMs and adds the real first-install/example/PTY lifecycle. It is not needed to run ordinary tests locally.

## Matrix

PRs and pushes to `main` run three CircleCI jobs on Xcode 26.4.1 / m4pro.medium. Linux tests and dependency audits still run separately in GitHub Actions. Manual runs default to the same three jobs unless `full-compatibility` is explicitly set to `true`.

| Job | Node | When | Scope |
|---|---|---|---|
| macos-secret-scan | 22.23.4 | Always | Pinned Gitleaks history/candidate gate and location-only findings |
| macos-orca-live-node22 | 22.23.4 | Always | Core, Orca plugin checks, staging, private first install, SQLite, and example lifecycle; see PR selection below |
| macos-orca-live-node26-latest | Rolling stable 26.x | Always | Same default checks; see PR selection below |
| macos-core-node22 | 22.23.4 | Full only | Core regressions and shipping allowlist |
| macos-core-node24 | 24.22.1 | Full only | Same core checks |
| macos-orca-live-node24 | 24.22.1 | Full only | Same live checks |
| macos-orca-live-node26-baseline | 26.13.0 (first 26 LTS) | Full only | Same live checks |
| macos-orca-live-node26-patch | 26.13.1 | Full only | Same live checks |
| macos-orca-live-latest-rig-node-* | All five Node versions above | Full only | Live checks with the latest stable OpenRig |

Node 26's rolling patch and the official OpenRig `latest` tag can change without a repository diff. Use the full compatibility matrix to verify those external versions, and when adopting a new major version of Node, OpenRig, or Orca. The `macos-compatibility` workflow replaces `macos-validation` for that run. It is not scheduled and does not run automatically on PRs or pushes. In CircleCI, select the pipeline and branch under **Trigger Pipeline**, then use **Add Parameters** to set the Boolean `full-compatibility` parameter to `true`. For this project's CLI:

```sh
circleci pipeline run \
  --project circleci/4b33f991-6901-4499-9855-5965f4396514/7488aefc-b9ab-4810-a845-3fb1fb6a7575 \
  --definition-id e02de98b-6ed9-4941-9351-dcba583264f3 \
  --branch main --param full-compatibility=true
```

Intel Mac validation remains [a separate manual run](INTEL-CI.md) on reviewed code.

The pinned Node orb resolves `26` to the latest stable 26.x release (26.14.0 as of December 2026, per the [Node.js release index](https://nodejs.org/dist/index.json)). Fixed cells require the exact patch; the rolling cell refuses other majors, prereleases, and releases below 26.13.0. In the full matrix each Node lane runs twice: `supported` exercises the plugin's private first install of OpenRig 0.7.13, and `latest` resolves the official npm `latest` tag to a stable exact version and installs it in a separate disposable prefix. Both run the live plugin checks and fail unless the reported Node and OpenRig versions match the cell. Frozen-bundle launch remains restricted to the supported OpenRig pin: other versions must validate the templates and prove that the frozen-launch review is refused before any archive is staged. No self-hosted runner, model account, secret context, deployment or publication is configured.

All core and live jobs require `macos-secret-scan` to pass. Gitleaks 8.24.3 is downloaded from its official release into a private temporary directory, verified against a pinned SHA-256, and removed afterward. Both reachable Git history and a private copy of current Git candidates are checked; untracked first-commit files are included, ignored dependency/profile trees are not copied, and force-tracked credential files are blocked. Raw scanner streams and reports are withheld and deleted. Only locations/rule IDs are uploaded. Failure to complete either scan is not a pass.

The config pins `circleci/node@7.2.1`. Only npm downloads are cached, keyed by macOS/ARM64/Node/lockfile. Profiles, accounts, app runtime state and native SQLite installations are not cached across jobs.

## Incremental PR validation

The two default live jobs run in **observe** mode on PRs: they compute a candidate plan but still run every core test and the full live workload. Review each job's `ci-results/orca/summary.json` (also printed in the job log): `selection` records the event base/head, actual and expected checkout, merge base and compared SHA ranges, changed paths, selected tests/steps, omission candidates, fallback reason if any, and the plan actually used. The top-level `steps` records completed steps and their outcomes.

After reviewing representative observations, set `OPENRIG_CI_PR_MODE=apply` under **Project Settings → Environment Variables** in CircleCI. Remove it or set it to `observe` to restore full execution while collecting plans. This setting only affects the two default PR live jobs. `main`, manual runs, `full-compatibility=true`, and the separate full-history and working-tree secret gate are unchanged.

- Explicitly listed prose and static media use repository text checks. Shipped docs also run package/staging tests and stage on both lanes; Node 22 additionally inspects the staged plugin with the pinned Orca CLI, without launching the live sandbox.
- UI and visualizer changes run affected core tests on both lanes. Node 22 also checks generated asset integrity during staging, runs type and plugin checks, and runs the Orca live sandbox. The reduced Orca test invocation is scoped to `src/`, so Orca does not rediscover all core tests under `test/`. Node 26 runs only the selected core tests (including package/asset integrity tests) unless another change adds checks.
- Runtime, worker, protocol, installation and CI code, manifests or lockfiles, and shared UI/runtime modules keep both live jobs at full coverage. Mixed changes combine their required checks; unknown paths or dependencies also fall back to full execution.

`ci/pr-impact.mjs` holds the reviewed path and test mapping. Update it when adding a dependency, including indirect file reads, fixtures, or generated assets. Executable examples are not prose. The selector uses the existing visualizer source list and the asset inventories from the actual compared revisions. It compares the PR merge base to the head, and for a verified two-parent merge checkout also compares the event base to that checkout. Both sides of a rename and deleted paths contribute. Missing or ambiguous history, checkout mismatch, or comparison errors never produce a reduced plan.

### Nx observation on CircleCI

The two default PR jobs also compare the existing plan with `nx affected --stdin --graph=stdout`. This is observation only: Nx does not execute targets, change `selection.executed`, or replace the existing PR policy's `observe`/`apply` switch. The history gate and the full execution plans on `main`, manual, and full compatibility runs are unchanged, as are the Linux jobs and Intel validation. Set `OPENRIG_CI_NX_OBSERVE=false` in CircleCI project environment variables to disable both Nx reports.

The comparison reads only the changed paths already accepted by `ci/pr-impact.mjs`. `ci/nx/` defines a single plan-only project; the observer copies its catalog to a disposable workspace outside the checkout and uses the reviewed shared baseline as a named input. An `nx` section in `selection` reports the resolved version, target and candidate test/step lists, `missingFromNx`, `additionalInNx`, and elapsed time for a successful comparison. The status is `full-guard` when the existing policy requires a full run (including changes to the Nx CI code itself) or `unavailable` if installation, audit, or graph parsing fails. Neither changes the original execution plan. Review missing checks and installation overhead on representative PRs before proposing any switch to Nx-driven execution.

On `main` pushes, the same two jobs also write `selection.nxParity` to their `ci-results/orca/summary.json` artifacts. This runs both planners on three synthetic PRs: documentation only, visualizer CSS only, and both together. It uses one audited Nx installation per job. `scope: synthetic-pr` distinguishes this evidence from a comparison of the push's actual diff, which is still validated in full. `status: match` means that every case has identical test and step lists between the two methods. `different` includes the missing and additional items, and `unavailable` means at least one case could not be compared. These statuses are diagnostic and do not change the full execution plan or job result.

Nx is a separate CI tool, not a plugin dependency. The observer resolves `nx@latest` from the public npm registry with lifecycle scripts disabled and audits the temporary lockfile before invoking Nx. The temporary override only replaces the affected `minimatch` range with `11.0.10` ([GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w)). Remove it when the latest Nx no longer declares an affected version and its standalone audit passes. No Nx Cloud, task result cache, checked-in Nx lockfile, or new credentials are needed.

Ordinary tests cover the observer without downloading Nx. To also test the real registry install, audit and target graph locally:

```sh
OPENRIG_TEST_NX=true node --test test/ci-nx.test.mjs
```

## Pinned Orca bootstrap

`ci/settings.mjs` pins:

- Orca **1.4.258**, official `orca-macos-arm64.dmg` GitHub release asset.
- SHA-256 `101a3452097ec303ef43b5e5ff06a86dfa8c534e17154c85be0a9297eba55199`.
- Bundle ID `com.stablyai.orca`, signing Team ID `6CX3WHS9HZ`.

`ci/bootstrap-orca.mjs` verifies the DMG hash **before mounting**, copies the app into a disposable user-owned directory, verifies its code signature and publisher, checks its CLI version, and detaches the DMG. It never replaces `/Applications/Orca.app`, installs a latest cask, or disables Gatekeeper/SIP. The runner records its owned download directory and removes it in `finally` after success or failure. An externally supplied `--orca-cli` path is not owned and is never removed.

tmux is mandatory whenever the plan runs the live sandbox. In those CircleCI jobs, the worker calls `ci/ensure-tmux.mjs --install` to reuse a working installation or install it with the disposable VM's Homebrew. Automatic installation is restricted to macOS ARM64 with `CIRCLECI=true`; ordinary tests and developer verify-only runs never install software. The worker independently repeats the verify-only preflight before dependencies or Orca startup and records `tmux-preflight` in JUnit/logs and the binary/version in its summary. Standard Homebrew directories are appended without shadowing the selected Node installation.

Readiness requires `tmux -V`, a detached session and a verified session name on a short task-owned private socket, followed by server cleanup. The probe uses `-f /dev/null`, removes inherited tmux identity and never targets the default/personal server. Missing binaries, broken execution, session failures, interrupted installations and cleanup failures block live execution.

The first hosted live job installed tmux 3.8 successfully, but Homebrew returned exit 1 after `ca-certificates`/`openssl@4` post-install warnings, stopping the old one-line setup before any Orca tests. The replacement disables opportunistic Homebrew update/cleanup and accepts that ordinary exit 1 **only if the installed tmux passes every functional/cleanup check**. Other abnormal exits are not recovered; a nonzero status is disclosed rather than silently ignored. This validates tmux readiness, not the health of unrelated Homebrew packages.

There is no provider CLI installation or login. The supported OpenRig lane starts with a fresh managed prefix and exercises the plugin installer through an actual Orca terminal. The latest lane first installs the exact npm release for that job's Node and exercises the plugin's existing-installation path without changing the shipped package pin.

## Onboarding: no computer use required for the pinned release

No public packaged `--skip-onboarding` switch was found for Orca 1.4.258. Its **own E2E helper seeds `orca-data.json` before the first launch**:

- [upstream app fixture](https://github.com/stablyai/orca/blob/v1.4.258/tests/e2e/helpers/orca-app.ts)
- [upstream completed-profile fixture](https://github.com/stablyai/orca/blob/v1.4.258/tests/e2e/helpers/e2e-completed-onboarding-profile.ts)
- [onboarding visibility gate](https://github.com/stablyai/orca/blob/v1.4.258/src/renderer/src/components/onboarding/should-show-onboarding.ts)

`scripts/ci-support.mjs` uses that migration input in a **new empty, task-owned profile only**. It records onboarding as dismissed, disables telemetry, and suppresses first-use education overlays. Existing/nonempty profiles are refused. This is a version-pinned test fixture, not a stable public settings API or a product feature that bypasses normal onboarding.

It does not edit a running profile DB, grant TCC permissions, enable provider trust, or modify personal settings. Local real-app light/dark panel captures work without computer use. Updating Orca requires revalidating the fixture contract; a failed migration or capture is not silently skipped.

## Live suite and artifacts

`node scripts/sandbox.mjs --install --approve-plugin --output <directory>` stages only shipping files outside the source tree, starts an isolated Orca profile, and checks:

1. Plugin consent is for exactly the expected trusted-worker and three capabilities.
2. The fresh private prefix does not yet contain a working OpenRig.
3. The supported lane downloads pinned OpenRig via the plugin's install command in an actual Orca terminal; the latest lane uses its isolated, preinstalled npm release.
4. Node/tmux and a real SQLite query work; provider remains `none`.
5. The isolated daemon starts with no kernel or agent.
6. Standalone `rig tui` opens in an Orca PTY for the verified empty instance. Opening and closing it creates no seats and preserves the daemon.
7. The plugin creates its two-seat terminal-only example and verifies both running seats through Native inventory.
8. Read-only Native observations verify the demo pod and its declared relationship.
9. A separately confirmed Stop demo action stops that recorded team.
10. Claude-only and Codex-only templates are created; real OpenRig validates both RigSpecs and all AgentSpecs. No model process is launched.
11. On the supported pin, OpenRig freezes both templates into integrity-checked bundles and generates declared-setting/uncertainty reviews. Mutating original role files does not change the archives.
12. On the supported pin, the frozen-bundle confirmation program launches a two-seat terminal-only fixture after acknowledgment. On other versions, the test verifies the explicit version refusal and that no archive was staged. No model runtime is used.
13. Example Window renders in light/440 px and dark/320 px modes; a native walkthrough control is driven before capture.
14. Test-owned teams, daemon, plugin, terminals, desktop and terminal host are cleaned up.

Checks have stable IDs. The CI worker rejects missing/duplicate required checks, an error exit, missing capture evidence or incompatible runtime metadata. Cleanup errors fail the test. A macOS `?E` process-exit transition is observed within a bounded wait; an unrelated or uninspectable live PID is never treated as owned.

Artifacts:

```text
ci-results/orca/
  summary.json
  dependencies.log
  core-tests.log
  plugin-tests.log
  plugin-check.log
  ...other step logs...
  live/
    report.json
    examples-light.png
    examples-dark.png
test-reports/
  orca-core.xml
  orca-steps.xml
```

### CircleCI-compatible test reports

Node's built-in JUnit reporter can emit `<testcase>` directly inside `<testsuites>` for top-level tests. CircleCI rejects this with `invalid testsuites element: testcase`. `ci/junit-reporter.mjs` follows the reference project's allowlisted custom-reporter approach and always emits `testsuites > testsuite > testcase`. It preserves failures, skips/todos and hook failures, uses relative file identities and per-file ordinals, and excludes test payloads, console output, stack traces and absolute paths. Failed tests still produce a nonzero Node exit.

The original `41aa1f4` hosted workflow reported all four jobs successful and completed the live workload, yet all three `store_test_results` steps failed on the built-in reporter's XML. CircleCI treats this reporting error as nonfatal to the job, which explains why an automatically generated failure prompt disagreed with green workflow/commit statuses. Check step outcomes as well as the overall workflow; neither view alone proves clean result ingestion.

Each core and live job preserves `test-reports/` as separate downloadable JUnit artifacts, in addition to submitting them as test results. This makes report-format failures inspectable without requiring access to the executor.

Partial summaries and completed step logs are kept after failure. Exceptions outside command steps, including bootstrap/version/report validation, are recorded as failed JUnit cases while retaining the nonzero exit. Upload is limited to these generated report/log/image directories, never the temporary profile/HOME, account files, checkouts or environment dumps. The child environment is allowlisted; CI tokens, SSH agent, provider variables and inherited Orca identities are not forwarded. On developer machines with 1Password npm integration, npm commands retain that integration; the hosted jobs attach no credentials/context and need only public packages.

The screenshots are evidence of rendered panels, not a pixel-baseline comparison or proof of paid-agent quality. Full external-provider behavior remains outside CI.

## Local worker reproduction

The provider-neutral runner needs a committed checkout, exact Node version, and an unprivileged macOS ARM64 user. Normal local tests above do not require a commit or exact patch version.

```sh
node scripts/scan-secrets.mjs
node ci/check-secrets.mjs --bootstrap
node ci/run-ci.mjs --suite core --node-version 22.23.4
node ci/run-ci.mjs --suite core --node-version 24.22.1
node ci/run-ci.mjs --suite orca --node-version 22.23.4
node ci/run-ci.mjs --suite orca --node-version 24.22.1
node ci/run-ci.mjs --suite orca --node-version 26.13.0
node ci/run-ci.mjs --suite orca --node-version 26.13.1
# With the latest stable Node 26 selected:
node ci/run-ci.mjs --suite orca --node-version 26
# Test the current OpenRig release with the same Node cell:
node ci/run-ci.mjs --suite orca --node-version 26 --rig-version latest
```

For local reproduction with an already verified Orca installation, `--orca-cli /absolute/path/to/orca` skips the download but still requires version 1.4.258. Hosted config does not use that shortcut.

Do not use `circleci local execute` as proof of macOS execution: its Docker execution path is not a managed macOS VM.

## Connecting CircleCI

The repository must first exist at its intended Git remote with this config committed/pushed. Configure the CircleCI GitHub App project with:

- Its own repository for **both config and checkout source**.
- Config type **CircleCI**, path `.circleci/config.yml` (not GitHub Actions).
- One `only-build-prs` trigger: PR opened/synchronize/reopened, default branch push, manual/API.
- Config/checkout refs following the triggering revision, not pinned to another branch.
- No secret context. Verify the GitHub App's fork-PR exclusion; workflow expressions alone are not a fork security gate.
- Enable and verify GitHub secret scanning/push protection, private vulnerability reporting and dependency alerts where available. These are administrator settings, not effects of this config.

Automatic tags and non-main ordinary pushes are excluded by the workflow expression. Confirm macOS credits and `m4pro.medium` availability. Add check names to branch protection only after real hosted runs succeed.

### Connection and first-push diagnostics

The macOS route is a native CircleCI GitHub App connection, not a GitHub Actions dispatcher. The reference project's Actions workflow and `MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET` are for its separate Modal Ubuntu route; those secrets do not subscribe CircleCI to GitHub events and are not needed by these macOS jobs.

The initial implementation push reached GitHub at **2026-11-13 15:56:38 UTC**, but this project's CircleCI pipeline/trigger were created at **16:00:51–52 UTC**. CircleCI cannot retroactively receive that earlier push. Once connected, use a new main-branch push or one explicit API run; do not launch both to diagnose the same revision.

The existing connection was verified and retained, not duplicated:

- Project: `7488aefc-b9ab-4810-a845-3fb1fb6a7575`.
- Pipeline definition: `e02de98b-6ed9-4941-9351-dcba583264f3`.
- Both config and checkout repository: `hyein-cbio/openrig-on-orca`; native config `.circleci/config.yml`.
- Existing trigger: `eb14f558-05f0-40ad-b99c-f5599026e919`, enabled, updated in place from `all-pushes` to the reference's `only-build-prs` preset. Config and checkout refs are unpinned.

For GitHub App projects, legacy `gh/owner/repo` lookup can return `project.not_found` even while the project exists. Discover it with `circleci project list --json`, then use its project ID or CircleCI project slug:

```sh
circleci pipeline list --project-id 7488aefc-b9ab-4810-a845-3fb1fb6a7575 --json
circleci project trigger list --project-id 7488aefc-b9ab-4810-a845-3fb1fb6a7575 --pipeline-definition-id e02de98b-6ed9-4941-9351-dcba583264f3 --json
circleci run list --project circleci/4b33f991-6901-4499-9855-5965f4396514/7488aefc-b9ab-4810-a845-3fb1fb6a7575 --branch main --json
```

Check that a received run names the intended commit and creates the secret gate and the two supported-OpenRig live jobs. A manual `full-compatibility=true` run should instead create 13 jobs: the secret gate, both core jobs, and all ten live jobs (five Node versions × two OpenRig targets). A project connection, an empty GitHub commit-status response, or a pipeline record without workflows is not a passing test result. No secret values are needed for these metadata-only diagnostics.

## Validation status

Locally verified on macOS ARM64:

- CircleCI CLI config validation.
- Official DMG download, exact SHA-256, codesign/publisher and CLI version verification.
- The actual CI worker on pinned Node 22.23.4 and 24.22.1 in a disposable committed source snapshot.
- The earlier Node 22 run verified first install, the native Example Window, then-current demo view and stop checks, template validation and cleanup, with JUnit and artifact generation. This records an older product revision, not the current suite's coverage.
- The new publication gate was run locally with the pinned Gitleaks binary against both candidate files and reachable history. Frozen launch/input-consent regressions and real terminal-only bundle execution are covered separately from paid-provider behavior.

**This local evidence is not a hosted CircleCI pass.** The repository is now published and its CircleCI GitHub App connection has been inspected and aligned with the reference. Receiving a push and creating jobs is a separate checkpoint from successful managed-macOS execution. Inspect the actual revision's hosted job results before claiming that acceptance gate or making its checks mandatory.
