# Security Policy

This is an early-release, trusted-worker Orca plugin, not a security sandbox. Approving it grants code execution with your user account's access. Agent roles, read-only Live Agent timelines, and native permission settings are distinct controls; none should be described as universal containment.

## Verified content-hash false positives

The pinned scanner can mistake digest entries in test/fixtures/apple-silicon-baseline.json for generic API keys. Only that exact path, generic-api-key rule and a single complete JSON digest entry may be classified as a verified false positive. The entry must belong to the manifest files map and equal the SHA-256 of the referenced bytes; historical findings use the exact reported Git commit/blob, never current files. Directory findings use both the manifest and referenced bytes from the copied scanner-candidate snapshot, never the mutable checkout or a missing-file fallback. Escaped paths, missing proof, mismatches, other rules/files and multiline findings remain blocking. Counts are reported as verifiedBaselineHashes; no file-wide exemption or raw finding output is used.

## Manual stored-result report reads

Reports for you reads only exact external-source/canonical-destination compact queue lists over the same direct loopback GET-only transport. No sender identity/auth headers, inbox check-in, wildcard/unfiltered queue reads, redirects or transcript APIs are used. Sources are declared claims; a resolution may be written by another actor or previous occupant. Filtering and verified seat/rig identity prevent peer tasks from silently becoming user reports, but do not authenticate authorship or human receipt.

Each source window is capped at 20 rows and 1 MiB transport data, with up to four sequential sources, 10 cards and 16 KiB per plain-text body. Source task IDs, commands, paths and HTML inside a report are untrusted evidence only: never followed, interpreted or executed. Bodies are memory-only, manually requested, excluded from diagrams/exports and cleared on context changes/disposal. Automatic observations do not fetch them.

Manual **Check request / reply** reads only a plugin-owned request ID at its saved instance, verifies destination, declared source when recorded, and the immutable request-body hash, and returns at most 16 KiB of plain stored resolution. Native summaries may legitimately change. Closing the session clears stored reply state, prevents new operations/reads and discards late reply or preview results and callbacks. No request is resent by a check or by closing the panel.

## Reporting a vulnerability

Use the repository's private vulnerability reporting channel when enabled. Do not post credentials, private project contents, or working exploit details in a public issue. If private reporting is unavailable, request a private contact channel without disclosing the sensitive details. Do not include real model-provider credentials in reproductions.

## Verified launch boundary

- Automated agent launches require an absolute local YAML spec and the supported OpenRig version. Export library specs locally or use an example template; unresolved library names are blocked.
- Preparing a launch uses OpenRig's assembler to freeze the declared spec and resources in a private bundle. This preparation writes local review files but starts no team.
- Integrity checks, a read-only archive, a private directory, and hash checks before preview and execution bind launch to the frozen bytes. Changing the original YAML or role files does not change that launch. A changed or expired bundle requires a new review.
- The review displays bundle-derived runtime/model/permission declarations. Native model defaults, host settings, installed integrations and effective native permission enforcement may remain unverified. They are labelled explicitly; `ACCEPT UNVERIFIED SETTINGS` is required before `LAUNCH` when uncertainties remain.
- This does not protect against a malicious process already controlling the same user account, which could modify the plugin or other execution components. Only use trusted runtimes and review the disclosed host/native uncertainties.
- No automatic permission bypass, model substitution or extra kernel launch is requested. An unsuccessful launch can leave some seats running; inspect OpenRig before retrying.

Private review bundles can contain sensitive resources explicitly referenced by a selected spec. Treat `<data>/launches/`, `<data>/actions/`, instance state and account directories as private. Do not upload them as CI evidence or commit them. Do not remove a materialized bundle while a running team still needs its resources.

## Native inventory and untrusted visualization

Seat observations use a bounded native CLI field projection. Selected-pod relationships additionally use direct loopback GET `/api/whoami?compact=1&sessionName=…`, never full graph/spec/runtime-token or transcript-content endpoints. Requests do not follow redirects, use proxies, load credentials or send cookies; authentication failures remain unavailable. Compact API metadata is allowlist-projected into endpoint identities and relationship kinds, with no raw response/error retained. Limits are four concurrent reads, 2.5 seconds/256 KiB each, 80 selected seats and 160 displayed relationships. Missing identity/session data stays unknown; disagreement and membership drift remain partial. Default-local discovery refuses daemon records larger than 16 KiB under the effective HOME, accepts only local loopback metadata and pins the observed port without changing global settings. A different instance is read-only until explicit plugin-owned connection consent. Its key is checked at connection/review/view time and the saved scoped plan is checked again at confirmation; matching rig IDs in another instance do not authorize retargeting. Existing-home connections refuse managed daemon startup. Missing/truncated/malformed inventory never becomes an empty list or demo.

The optional Dashboard YAML preview parses only an explicitly selected/pasted document or explicitly requested labelled example; entering it invalidates pending reviews and locks pod operations/views until the native inventory is restored. The standalone development page also has a labelled example. That YAML parser/renderer makes no worker/daemon request and does not persist source or resolve AgentSpec/resource paths. The containing panel separately performs read-only environment discovery and offers explicit reviewed operations; internal navigation itself never executes an operation. YAML aliases, duplicate keys, custom tags, multiple documents and excessive input/nesting/topology sizes are refused. Only a bounded projection of declared pods/members/edges becomes generated Mermaid flowchart syntax; labels cannot supply directives, raw Mermaid, HTML or math. Strict Mermaid rendering is followed by SVG sanitization that removes executable/linked/image/foreign-object content. A content policy blocks network connections and images. This is defense in depth, not a claim that third-party renderers are vulnerability-free.

Generated local assets are pinned to the lockfile and covered by source/content hashes in `src/visualizer/assets.json`. Keep the dependency audit and asset-integrity tests passing when updating them; copied prebuilt Mermaid modules must also be updated, not merely the npm dependency tree. Explicit SVG export contains displayed topology and may expose private names or model declarations. Native save-dialog consent remains with the user.

Hub drill-down is a local, read-only projection of the bounded snapshot, not an operation or a new native-query path. Only explicit `delegates_to` metadata defines descendants; feedback/unknown kinds do not imply ownership. Stable seat identities and instance/pod-scoped history prevent generated SVG IDs from retargeting a focus after refresh. A removed focus returns to the overview. Hidden branches and omitted boundary/root-return arrows are disclosed, including observation completeness in SVG metadata; an intentionally reduced view must not be confused with a complete graph or a missing native relationship. Original membership, operation recipients and input limits are unchanged. Node labels, breadcrumbs and export descriptions remain untrusted plain text.

## Reviewed daemon startup

The instance selector is limited to the effective HOME’s default TUI home or saved plugin configuration; it does not write operation routing. Checking reads bounded native metadata/SQLite headers and probes only the selected local TCP port. Existing-home startup requires an exact verified DB and explicit selected-source review. Unreadable records, suspicious PIDs, inconsistent recorded ports/DB paths, a nonstandard native `db.path`, or occupied ports are not repaired or bypassed. Confirmation consumes the plan and rechecks native scope and executable selection, then passes `--no-kernel`, `--db`, and exact loopback host/port to OpenRig. Native locks and DB-conflict guards still apply. The plugin does not send shutdown signals, change settings, or revive teams as part of this action.

## Explicit Live Agent observation

Live Agent starts only from an explicit selected Native seat control. For Pi, it resolves only that seat’s managed history from the selected daemon’s read-only database, current occupant and exact Pi file token, committed account-switch ledger, and matching runner sidecar and JSONL header. Missing, changed or ambiguous paths fail closed; it does not search personal history or pick a file by directory, cwd or recency. The panel cannot supply a path or an offset. Per-panel leases expire; each read rechecks the original instance and Native identity, twice for a batch that returns new content. Replacement, shrinkage, same-size edits and bounded checkpoint/range mismatches stop the read. This is a bounded append reader, not verification of the entire historical file. It rechecks up to 128 KiB behind the cursor; older displayed rows outside that window are not reverified. No fallback, terminal input, agent invocation, network endpoint or new manifest grant is added.

The initial read considers the last 128 KiB, subsequent reads inspect at most 256 KiB of new file data at a time, and each reply caps the display projection at 24 rows and about 64 KiB. Incomplete lines wait for their newline; skipped and older records are disclosed. System prompts, arbitrary extension data and image bytes are excluded. User, thinking and output text can still contain sensitive data; thinking/output are collapsed by default. The vendored pi-esp browser view converts parsed Markdown to approved DOM elements and text, never inserting raw HTML, link destinations, or image URLs. It has no file reader, network service, or agent transport. The view retains at most 160 display units (grouped tool calls count toward the cap) in memory and does not save transcripts. It stops and clears rows on visibility loss, target loss or verification failure; no background watcher continues.

For `fx`, the worker permits only bounded loopback health/seat metadata reads and argv-based read-only calls to the local verified executables. It checks the daemon and socket, exact pane, same-user processes and the matching `fx` session before and after reading. Unrelated live-session rows, raw tool data and executable paths do not cross the bridge. Terminal preview is explicit, inert plain text and may contain sensitive on-screen content. It does not create a terminal or send input. Changed, missing or ambiguous identity clears the view rather than switching to another conversation.

## Historical artifacts

Private Pi transcript artifacts from older builds can contain full conversations and tool output. Treat any retained copies as sensitive local data; do not commit, upload, or include them in CI evidence.

## Automatic observation lifecycle

The opt-in one-minute timer is panel-local, OFF by default and has no mutation path: only pods.list and selected-pod pods.edges can be called. Report/body reads, authentication, terminal input, queue actions, daemon startup and connection writes remain outside it. Reviews, operations, unsaved configuration and YAML mode block the timer. Visibility must be positively established through standard document lifecycle plus visibility-tracking intersection; unknown/unsupported/hidden states stop timers and abort/discard work. Worker-side observation processes and compact HTTP reads honor cancellation where possible.

Retained data is explicitly stale after an error or one-minute age threshold. Connection mismatch is fail-closed, a missing target is not replaced, and obsolete responses cannot overwrite a newer context or an open review. Exponential 2/4/8-minute backoff and a single in-flight read bound load. Periodic snapshots are neither atomic nor proof that an agent is working/healthy; only explicit reviewed operations may affect agents.

## Outbound report previews

The explicit report-preview feature reads message content only from the bounded native sender outbox, on native-node hover/focus. It does not read transcript files, capture a pane, follow report paths, ask an agent to report, invoke a model or deliver anything. The shared HTTP reader permits only compact whoami and outbox-list GET routes on the observed loopback endpoint, with no redirects/proxies/cookies/credential lookup. Outbox bodies are bounded to a 1 MiB response and a 20-row window; native identities and pod/instance context are rechecked.

The worker returns at most 500 valid UTF-8 bytes of one body with provenance and delivery uncertainty, never the full response. Outbox attribution is a recorded claim, not authenticated authorship or proof that the current occupant sent it. Explicit automated wake entries and external/system/self recipients are excluded; an untyped notification is not semantically classified as a report. Preview cache and DOM are panel-memory only. The body is rendered with textContent in a tooltip outside the SVG; tooltip DOM is cleared on dismissal and cache entries expire or are invalidated on pod/inventory changes. Raw content is never executed, interpreted as instructions, logged or written to plugin storage. Sensitive message text can still be visible to someone looking at the local panel.

## Credential and publication safeguards

Repository ignore rules exclude developer/test scratch, local profiles/captures, private runtime/provider/instance/action/launch directories, logs/PIDs/sockets, SQLite sidecars and browser/CLI session exports. They deliberately retain the prebuilt `src/visualizer/` bundle, its integrity/notice files, public specs and reviewed documentation images. `test/ignore.test.mjs` checks this distinction in an isolated Git repository. The code-index directory remains covered by the user's global ignore, not a repository rule. Ignore rules do not protect already tracked files; candidate/history scanning remains mandatory before publication.

- The plugin reuses supported CLI authentication environments; it does not export Orca-managed accounts or print authentication-check output.
- Ignore rules cover common local credential files, keys, databases, bundles and generated state. Ignore rules alone are not secret detection, especially for force-staged files or prior commits.
- `node scripts/scan-secrets.mjs` checks Git candidates, including untracked first-commit files. Findings contain locations and rule IDs, never matched credential values.
- `node ci/check-secrets.mjs --bootstrap` additionally uses checksum-pinned Gitleaks for all reachable Git history and a private copy of the current Git candidate set. Raw scanner output and reports are not uploaded; only location-only results survive cleanup.
- The CircleCI secret gate must pass before core/live jobs proceed. Scanner failures or incomplete reports are failures, not clean results.
- Secret scanners are defense in depth, not a guarantee. If a real credential was committed or published, revoke/rotate it first; deleting the file or rewriting history alone is insufficient.

## Remote settings requiring an administrator

Before public release, enable and verify GitHub secret scanning/push protection where available, private vulnerability reporting, dependency alerts, trusted-PR trigger policy, and branch protection for the actual hosted CI checks. These repository-side changes do not enable remote settings or establish a hosted CircleCI pass. No Git remote or repository visibility is changed automatically.
