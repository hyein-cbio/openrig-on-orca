# Intel Mac support

Intel and Apple Silicon use the same plugin manifest, `src/worker.ts` entry, and staging command. Install from the repository as described in the [README](../README.md), or create and inspect a local package with `node scripts/stage.mjs`. There is no separate Intel plugin build. Use native x64 Orca and a compatible native x64 Node on Intel; the worker verifies OpenRig and its SQLite binding before reporting the setup as ready.

The shared runtime adds `/opt/local/bin` to its child-process search path on macOS x64 when the path is not already in the configured extra paths. It preserves the precedence of explicitly configured tools and extra paths, does not modify the process-wide PATH, and does not persist the MacPorts default. Intel Homebrew and the existing manual path configuration remain available. No permissions or team operations are architecture-specific.

Only the validation tooling is Intel-specific: it pins the x64 Orca app and verifies the native host, worker, selected Node, SQLite, tmux and the isolated live lifecycle. The [manual GitHub CI](INTEL-CI.md) uses that runner without changing the Apple Silicon CI entry point.

## Intel validation

Tested physical host: Intel Core i9-9880H (2.30 GHz), macOS 26.7.3 / Darwin 25.6.0, `uname -m = x86_64`. Native Node 22.23.4 (`x64`), Orca 1.4.258 x64, OpenRig 0.7.13 and tmux 3.8 are the live target. The personal Orca app remains untouched; the test app and tmux use private temporary prefixes.

```sh
npm ci --ignore-scripts
node --test test/*.test.mjs
"$ORCA_CLI_COMMAND" plugin types . --json
node node_modules/typescript/bin/tsc --noEmit -p .
"$ORCA_CLI_COMMAND" plugin test . --json
node scripts/intel/sandbox.mjs --install --approve-plugin --output ci-results/intel-orca/live
```

Set `ORCA_CLI_COMMAND` to the exact pinned x64 CLI. `--install` permits public package downloads/install scripts; `--approve-plugin` approves only the staged plugin's existing grants in an isolated profile, not model login or agent execution. The Intel driver requires `--output` and cleanup; it refuses `--keep` for evidence runs.

The driver creates a disposable copy of the shared test harness **outside the repository**, with absolute imports and Intel architecture assertions. It stages the same plugin as the shared harness. It imports that harness into the wrapper process so it cannot survive the wrapper timeout as a separate child. Cancellation blocks new normal commands and waits for owned command termination and the original cleanup; cleanup commands remain allowed. It does not edit the original harness or generate a product-code fork. Exact anchor checks fail closed if the original harness changes. The original install/lifecycle/browser/cleanup assertions still run. The additional report requires matching native x64 Node/worker and a successful real SQLite probe.

For the combined Intel pipeline, use a committed disposable source snapshot so the final tracked-clean gate is meaningful without committing the user's working tree:

```sh
node ci/intel/run-ci.mjs --suite orca --node-version 22.23.4 \
  --orca-cli "$ORCA_CLI_COMMAND" --output /absolute/path/to/intel-results
```

Omit `--orca-cli` to use the new Intel-only verified bootstrap. ARM64 installations continue using the original bootstrap. The hosted CircleCI matrix, Gitleaks bootstrap and automatic tmux installer are unchanged and ARM64-only. The Intel tmux preflight never installs packages automatically.

Official Intel asset: <https://github.com/stablyai/orca/releases/download/v1.4.258/orca-macos-x64.dmg>

SHA-256: `e28a685c42a62e0d9b35f3be3b41bde3db654342521d7194490b5ae37931cb3d`

Publisher: bundle `com.stablyai.orca`, Team ID `6CX3WHS9HZ`. Intel verification uses absolute system tools, not potentially shadowing conda/toolchain shims, and requires an x86_64 executable before invoking its CLI.

## Evidence and boundaries

The evidence below is historical: it covers the earlier opt-in Intel package and does not establish a native live pass for the unified package. Run the native Intel pipeline above against the exact release candidate before treating that package as hardware-verified.

Before the upstream refresh, the additive runtime/package's full local pipeline passed all 13 steps and 21 real no-model lifecycle checks. After integrating upstream `dbf7191` (one-minute refresh), local regressions passed 176 core / 209 Orca tests, including the controller/offline-failure tests; these totals include the core suite rather than adding to it. Typechecking and workflow lint passed. The refreshed baseline intentionally incorporates the upstream changes rather than restoring older Apple Silicon code. The subsequent PR lifecycle fixes passed 184 core / 217 Orca tests and a fresh native Intel pipeline (14 steps, 23 live checks), including explicit cleanup confirmation and verified removal of the staging directory. No hosted workflow pass is implied; see [manual Intel CI](INTEL-CI.md).

[verification/intel-macos.json](verification/intel-macos.json) records the tested historical implementation, commit and results. Live runner logs, JUnit results and screenshots are separate CI evidence; local `ci-results/` are ignored by Git.

The recorded no-model Intel run covered fresh installation, real SQLite, a no-agent daemon, both terminal-only demo seats, the then-current demo view and stop checks, native pod/relationship reads, template validation and frozen terminal-only launch, LR/TB geometry, bounded outbox hover previews, two-view navigation, light/dark panel capture and owned-process cleanup. Fixtures are labelled simulation, not AI work. Browser interaction uses a task-owned native snapshot with no worker bridge; native captures can include an in-progress environment scan. Screenshots prove rendering, not completion of every operation.

Retained visual evidence: [dashboard](images/intel-macos-dashboard.png), [narrow dark preparation panel](images/intel-macos-preparation.png).

**Not established:** actual provider authentication, paid-agent startup/model responses, real-agent instruction delivery or durable-task processing, native OS SVG save-dialog interaction, real package-manager installation, every macOS/Node version, or hosted Intel CI. Their automated fixture coverage is not equivalent to successful real-provider execution. The historical Intel result is not an ARM64 hardware test.
