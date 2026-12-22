# Install a Praxis Hermes worker

The optional standalone Worker installer requires Hermes Agent 0.23.3 at `caafe5389ae585ef77387a962aee05b1bcf17029` on Linux x64. If you are setting up the desktop app, follow [desktop Setup](../desktop/README.md#local-setup), which can reuse a verified installation of Hermes Agent 0.23.5 or newer.

Run `/absolute/path/to/hermes --version` to check the launcher. If the version differs from 0.23.3, point `--hermes-bin` at a separate 0.23.3 launcher and use a dedicated root. Keep active profiles intact. Validation below uses isolated fixture profiles.

The standalone worker uses a dedicated native home and a scoped Praxis MCP principal. Each worker can inspect its assigned work and submit findings and skill proposals. The default profile uses the pinned Axiom core through the same native installer as the [standalone Praxis Hermes manager](manager.md).

## Install or replace

Build Praxis with `npm ci` and `npm run build`. Use the extracted [Axiom v1.0.0 runtime](../desktop/release.md#install) as the pinned Axiom dependency.

```sh
node scripts/hermes/install-worker.mjs \
  --hermes-bin /absolute/path/to/hermes \
  --hermes-home /absolute/path/to/dedicated-worker-root \
  --profile praxis-worker-one \
  --axiom-root /absolute/path/to/built-axiom
```

Give each concurrent worker its own empty root and profile name. The installer creates the profile without copying credentials, sessions, skills, or aliases from the active Hermes installation. Use `--mcp-origin http://127.0.0.1:PORT/mcp` for a different local Praxis MCP port.

Reinstalls preserve the profile's `SOUL.md` and existing native MCP configuration. Pass `--replace` to reinstall the worker personality and update the managed Axiom bundle. Your model configuration, local credentials, and native conversation history remain usable. Open a new native session for a changed personality. With `policy.axiomEnabled` disabled in [Praxis settings](../settings.md), the installer skips Axiom lifecycle changes and omits the `--axiom-root` requirement. Manage optional policy profiles through Axiom's native lifecycle.

## Connect and run

### Isolated workspace checks

On Windows each check requests uncompressed storage for its new, empty validation directory before creating the isolated source, temporary files and npm cache. If the file system lacks this option, the check continues with the volume default. The parent and previous runs keep their storage settings. Check the recorded tests and exit codes even when setup succeeded.

Before committing, a managed Windows worker can request `capture_checkpoint` on its scoped reporting connector with `{ "sessionId": "<assigned-session>", "check": "workspace" }`. New Windows worker profiles include the tool; an existing profile needs the operator to enable it on its managed connector. A static reporting grant or an old reporter does not acquire capture authority. Do not read the operational database or supply a command, file list, or destination.

Capture compares the **working files**, including new files and deletions, with the approved base. Keep HEAD at that base. Unsupported entries, unapproved changes (including staged paths), and unstable inputs are refused. Only root dependencies and browsers provisioned by the preparation are omitted; they are not check inputs. The host retains the capture ID, exact scope and native run, changed paths and SHA-256 manifest digest. It does not execute changed code.

For an assignment that leaves the source unchanged, the same scoped tool accepts `{ "sessionId": "<assigned-session>", "check": "clean" }`. The host verifies the index and working files against the approved base, including files the worker is allowed to edit. It returns a current observation bound to the exact run, base and manifest. Continue with the normal native completion steps after a successful observation.

With the pinned Node, run `node scripts/praxis-worker-checks.mjs <base> --checkpoint <id> <digest>` using the returned fields. The worker copies the input to a fresh sibling, checks its digest, and runs the fixed workspace checks there. Report the **host capture ID and worker outcome receipt together**: the outcome alone does not establish approval. Request a fresh capture after repairing a failing test. Preserve both receipts; continue with the normal final commit and independent application check.

For a prepared Praxis repository on a local Windows drive with this script, commit the approved changes first. From the prepared worktree root, run `git rev-parse HEAD`, then `node scripts/praxis-worker-checks.mjs <full-local-HEAD>` with the pinned Node and bundled npm. Replace the placeholder with the full hash, not the branch name or the pre-assignment revision.

For focused Chromium coverage, append `--browser apps/desktop/src/app/<directory>/<test>.browser.mjs` to the committed or checkpoint command. Use the actual path of one desktop browser test in the selected snapshot. The snapshot must declare headless Chromium under `praxisPreparation`. The checker uses the pinned Playwright release and the prepared checkout’s qualified Chromium cache. It copies the browser into the run directory and writes dependency, build, and browser output there. Each attempt reports the selected test and, when launched, the browser version and evidence directory. If the captured draft changes during the check, capture it again before using that result. Complete the normal final commit and owned application handoff after the focused check passes.

The command materializes committed files in a fresh `praxis/artifacts/checks-*` directory of the same workspace and runs `npm ci`, `npm test`, `npm run typecheck`, and `npm run build` there. Return the commit, printed `receipt.json` path and the log paths it lists. A nonzero exit is not a pass. If the commit changes, rerun. Do not copy caches into source or clean, hide, or exclude files to force a handoff. The receipt is workspace-check evidence, not the owned post-work application verdict: that still requires the worker to exit and the original source to pass preflight.

Successful ordinary and checkpoint workspace checks compact their private source, temporary directory and npm cache after writing the outcome receipt. The run directory keeps the receipt and check logs. Append `--keep-scratch` as the final argument to keep successful scratch for diagnostics. Failed or uncertain runs retain their scratch. Native and focused browser checks retain scratch by default. The sibling `scratch-retention.jsonl` records the cleanup disposition for ordinary and checkpoint runs. A pending entry without a final entry leaves cleanup unverified.
Each `npm test` run schedules up to two test files at once. Several files launch their own hosts, Git commands and worker processes. This limit keeps those subprocesses from overwhelming a Windows machine when two workers validate in parallel. Each worker still runs the full suite in its own directory with the original test deadlines.

For Windows Rust-backed work, also run `node scripts/praxis-worker-checks.mjs <full-local-HEAD> --native`. Native qualification requires a committed revision. Install the checked-in `apps/desktop/src-tauri/rust-toolchain.toml` release for `x86_64-pc-windows-msvc` with rustfmt and clippy, plus Visual Studio x64 C++ tools and a Windows SDK. Portable Rustup installations require the operator to set `RUSTUP_HOME` in the worker launch environment; otherwise the standard user `.rustup` directory is used. Cargo itself comes from that pinned installation, not PATH; dependency downloads and compilation use a fresh per-run Cargo home and target directory. Do not pass commands, install paths, caches or overrides on the command line.

Native mode normally retains all scratch. Add `--native --compact-native-scratch` after the approved revision to remove only this run’s `target` and `cargo-home` directories after all checks pass. The run keeps its source, logs, receipts and other scratch. An optional final `--keep-scratch` overrides compaction, and failed or unverified runs retain their scratch. The `scratch-retention.jsonl` journal records the two directory identities and cleanup disposition.

Native mode qualifies the compiler, linker and SDK before installing the locked npm dependencies and building the Angular desktop assets inside the isolated source. It then runs format, locked tests, Clippy, IPC bindings comparison and stale-binding rejection. Return the native receipt as well as the workspace receipt. Native log names are relative to the receipt directory. On qualification failure, report the cause and the single repair action in the receipt. After operator repair, rerun the same command; its fresh artifact directory preserves the failed attempt. Neither receipt replaces Manager review.

### Worker reporting connection

Create a unique high-entropy bearer for each worker and configure its corresponding grant in the [Praxis MCP authority file](../mcp/README.md). Give the worker its own principal, task, and session IDs. Enable reporting for that session and leave `actionKinds` empty. Keep management and curated-library authority with the owner or manager principal.

```json
{
  "principalId": "principal_worker_one",
  "tokenDigest": "<worker bearer SHA-256 hex digest>",
  "taskIds": ["task_worker_one"],
  "sessions": [{ "sessionId": "session_worker_one", "canReport": true }],
  "actionKinds": []
}
```

1. In the installed profile's `.env`, set `PRAXIS_MCP_TOKEN` to the worker's bearer and `API_SERVER_KEY` to a separate strong gateway bearer. Configure a model and credential in the same profile.
2. Start the [Praxis MCP service](../mcp/README.md). It owns grants and accepts scoped reports while the manager is offline.
3. Start the worker gateway with a unique localhost port and its own root. Keep the gateway bearer in the profile's `.env`.

```sh
HERMES_HOME=/absolute/path/to/dedicated-worker-root \
API_SERVER_ENABLED=true API_SERVER_HOST=127.0.0.1 API_SERVER_PORT=8643 \
hermes -p praxis-worker-one gateway run
```

Submit an assignment through the [Hermes runtime adapter](runtime.md) at `http://127.0.0.1:8643/p/praxis-worker-one` with the worker's native gateway bearer. Use the same task and session identifiers as the MCP grant and include the objective, allowed scope, limits, and acceptance criteria in the assignment.

The profile exposes task and session inspection and `report_worker`. With the [opt-in curation service](https://github.com/DanielssonThomas/Praxis/issues/22), `propose_skill` accepts evidence-backed proposals and `load_curated_skill` reads the specific approved skill version granted to the session. If the service is unavailable, include a proposed skill and its evidence in the scoped result text. The profile grants no terminal, filesystem, delegation, or native skill maintenance tools. Separate native profiles protect conversation and profile state. Operating-system access is governed by the account running Hermes.

## Verify

With Praxis built, run the fixture against the pinned source launchers. It uses disposable profiles and a scripted local provider.

```sh
PRAXIS_HERMES_BIN=/absolute/path/to/hermes \
PRAXIS_AXIOM_ROOT=/absolute/path/to/built-axiom \
node --test tests/runtime/hermes/worker-install.live.mjs tests/runtime/skill-curation.live.mjs
```

The fixtures exercise concurrent native assignments, profile and conversation isolation, loaded Axiom policy, and authority denials while the manager is offline. The installed worker also exercises scoped proposals and reads the selected published skill version through the curation service.


## Imported skills in the Setup worker

In [desktop Setup](../desktop/README.md#local-setup), review compatible Codex CLI and Claude Code skills for the `praxis-worker` profile. A skill has a separate selection for each eligible profile. Choose the Worker entry for each skill you want in that profile, then approve Setup. The import summary identifies the target profile and outcome for each selection.

The Setup Worker keeps its scoped Praxis tools. Setup applies compatible MCP definitions, instructions, and memory to the Manager. Sign in for a connection that requires authorization in the Manager profile identified by Setup. Each source account keeps its credentials and session state. The [manual worker installer](#install-or-replace) creates a separate profile with its own configured access.

## Prepared Hermes worktrees

Set `PRAXIS_HERMES_WORKTREES_FILE` to an absolute, operator-owned JSON file to enroll exact tasks with a Hermes Kanban worker. Use a local Git checkout registered in the selected Praxis workspace. Configure the same native board and file-capable worker profile that the Hermes dispatcher and owner gateway use. The prepared-worktree adapter requires Hermes 0.23.5. Existing named worker profiles installed by the reporting setup keep their scoped tools.

```json
{
  "schemaVersion": 1,
  "assignments": [
    {
      "taskId": "task_example",
      "sessionId": "session_example",
      "workspaceId": "workspace_example",
      "repositoryId": "repository_00000000-0000-4000-8000-000000000001",
      "checkoutId": "checkout_00000000-0000-4000-8000-000000000001",
      "base": "refs/heads/trunk",
      "assignee": "worktree-worker",
      "brief": "Implement the approved task and report the result.",
      "ownedPaths": ["src/example.ts"]
    }
  ]
}
```

Use an exact local branch or tag ref, remote-tracking ref already available locally, or a full commit ID. Praxis resolves the base before approval and confirms it again before handing off the native task. Approve the request in **Activity**. The runtime enrollment selects the execution backend. The existing actor grant and Activity decision authorize the task. Hermes receives the owned path list in the task brief, and the worker profile and operating-system account govern file access.

**Overview** reports preparation, the resolved revision and the retained or removed checkout. Native Kanban continues processing independently if Praxis closes. Praxis conservatively retains clean work until the native card is archived and its exact owner has settled. Modified, untracked or ignored files, unpublished commits, and uncertain ownership retain the checkout. The workspace cache persists independently.

On Windows x64, the opt-in native regression uses a disposable prequalified Hermes 0.23.5 profile and a scripted loopback provider. Set `PRAXIS_HERMES_BIN` to the installed Hermes launcher and `PRAXIS_HERMES_WORKTREE_LIVE=1`, then run `node --test --test-name-pattern "pinned Windows Hermes owner" tests/hermes/worktrees.test.mjs` from the built workspace.

## Project preparation

Choose a default under **Worker project preparation** during workspace enrollment or in **Settings → Workspaces**. **Prepare on demand** leaves installation to the approved worker or operator. **Reuse compatible downloads with the same package manager** runs a frozen installation in the exact approved worker checkout. **Evaluate a package manager migration separately** leaves all project files in place and hands migration evaluation to a separate task. Changing the default does not run a project command.

Projects that declare `chromium` under `praxisPreparation.browsers` can set `praxisPreparation.headlessChromium` to `true` when their verification uses the headless shell. Praxis qualifies and caches that download separately from a full Chromium installation.

Qualified automatic preparation modes use bundled Node 24.22.3 with npm 11.19.1 or declared pnpm 11.25.0. The pnpm workspace declares an isolated linker, copy import, and both global virtual store and side-effect caching off. Use a trusted pnpm installation on the host or set `PRAXIS_PROJECT_PNPM_CLI` to its absolute installed CLI path. Projects with directory, credential, runtime, or tool requirements that Praxis cannot qualify remain available for on-demand preparation. The project retains its lockfile, lifecycle configuration, and selected manager.

A successful installation publishes only its compatible download store under the selected workspace's `praxis/cache`. Each worker install and browser directory is independently writable, and the cache outlives worker checkout cleanup. **Overview** records download reuse, frozen install duration and available lifecycle observations. It shows browser and application verification when the project declares them. An interrupted or failed installation keeps the checkout available for diagnosis.

When a source revision changes, a new npm store can start with locked package archives from a completed installation on the same registered checkout. Praxis matches the project inputs, runtime and platform, then checks each archive against its SHA-512 lockfile integrity. The new revision gets its own store. It never imports indexes, lifecycle outputs or installed packages from the earlier revision. npm still runs a frozen installation with the declared lifecycle settings. A cold store can therefore include some verified archives. The count in Overview describes the archives supplied to npm. It does not measure network traffic.

On Windows, Praxis requests uncompressed storage for a new, empty `node_modules` directory before the approved npm install. This reduces delays when the checkout inherits NTFS compression. The parent checkout, existing dependency folders and other worker attempts keep their original settings. The normal install still runs if the file system lacks compression support.

Name an existing application verification script under `praxisPreparation.verify` in `package.json`. Optionally declare `praxisPreparation.browsers` as a list of the project's installed Playwright browsers (`chromium`, `firefox`, or `webkit`). Praxis prepares and launches those browsers using the compatible cache, records that compatibility, and supplies the worker-local browser path in its brief.

On Windows, Praxis requests uncompressed storage for each new private download directory. Existing files and the workspace compression setting stay unchanged. When a compatible Playwright download is already available, Praxis launches the browsers from a private copy and moves that verified directory into the empty checkout location. A cross-volume transfer still uses a separate copy. If preparation stops, inspect the original approval before requesting a fresh checkout.

After the exact Hermes run is archived and releases its worker, Praxis can remove the worker-local Playwright downloads once the application lease closes. Praxis matches the copy to the published compatible download entry before removing each file. The shared copy and checkout evidence stay available. A changed, tracked or redirected browser directory is retained. Restart Praxis to retry interrupted cleanup against the remaining files.
### Owned application checks

Startup waits up to 60 seconds within the remaining preparation or verification budget. The status shows whether Praxis is waiting for the owned listener or for a successful HTTP response. For a listener timeout, check the build and declared start script. For an HTTP timeout, check the declared readiness path. Praxis still verifies native ownership and cleanup. A timed-out startup never authorizes another dispatch. If the attempt never reached Hermes and cleanup is confirmed, request a fresh checkout. For a settled run, use **Retry verification** when offered.

On Windows x64, a project that uses automatic preparation can declare its application entry point and an HTTP readiness path.

```json
{
  "scripts": {
    "start:worker": "node application.mjs",
    "verify:worker": "node verification.mjs"
  },
  "praxisPreparation": {
    "application": { "start": "start:worker", "readyPath": "/health" },
    "verify": "verify:worker",
    "browsers": ["chromium"]
  }
}
```

The start script runs in the worker checkout and binds to its supplied `HOST` and `PORT`. Praxis checks that the Windows listener belongs to this exact Job and that the readiness path responds, then supplies `PRAXIS_APPLICATION_URL` to the verification script. Each run gets separate `PRAXIS_APP_DATA_DIR`, `PRAXIS_APP_BUILD_DIR` and `PRAXIS_BROWSER_PROFILE` locations. Use the supplied `PRAXIS_BROWSER_DOWNLOADS`, `PRAXIS_BROWSER_TRACES`, `PRAXIS_BROWSER_REPORTS` and `PRAXIS_VERIFICATION_ARTIFACTS` locations. Each script starts its own browser context or persistent profile. Windows uses short paths to the worker’s own prepared browser binaries on the same volume. If a project starts a Playwright MCP instance, give that session a new process and its own supplied browser profile.

**Settings → Workspaces** sets the host's concurrent application checks from one to four. Overview shows capacity waits, startup, the verified endpoint, cleanup and workspace artifacts. Windows Job cleanup is independent of Git worktree retention. A native owner that cannot confirm cleanup keeps its reservation for recovery.

Checks performed during preparation describe the approved, pre-assignment source. The verification receipt covers the physical worker checkout, Git revision and bounded materialized tracked source. Post-work checks require the exact settled worker run and a revision descended from its approved base. Stage or commit new source files before requesting a post-work check. Checks that exceed the source inspection limits or cannot qualify their inputs leave the checkout available for review. Existing tasks and platforms without qualified ownership can still prepare their dependencies and continue with the reported verification limitation.

Native preparation and owned application processes run with the current user's OS access. Checkouts, build outputs, browser profiles and per-run artifacts each have their own paths. The runtime's native permission configuration governs its tools.

### Request prepared work from Manager

In **Settings → Workspaces**, select an existing dedicated named worker profile in the managed Hermes dispatcher. Praxis verifies the physical profile, effective CLI file tools, configured model, and Hermes 0.23.5. **Clear worker profile** withdraws it from future dispatch. The selected profile retains its existing permissions, and the workspace's preparation mode and application capacity still apply.

In Manager, open **Delegate a task** and select a registered checkout. Enter a full Git ref or commit, the objective, explicit acceptance criteria, and allowed repository-relative paths. Include known interfaces, dependencies, and uncertainties. Praxis records the exact task scope for **Activity** approval. The prepared brief identifies the branch and session, includes applicable bounded repository instructions and current opted-in project facts when available, and describes how to report verification evidence.

You can select a current reviewed workflow from the same workspace. Praxis records its exact skill version and source evidence for the task and checks it on-device. Provider requirements need a separately qualified inference route. Hermes receives the criteria entered in the task form, and Manager shows the workflow adoption and its review status.

Use **Refresh task results** in Manager. Praxis checks that the exact native owner has settled before inspecting the recorded worktree. On Windows x64, a qualified application check shows its own verification URL, artifacts and cleanup receipt. **Retry verification** checks the same retained run after an interruption or a failure with confirmed resource closure.

If the result says the checkout needs prepared browsers, the application check stopped before launch. **Retry verification** only rechecks the saved run. It does not install dependencies, download browsers or start a worker.

1. Check the original task, native run and source revision in Manager. Keep this checkout and its tracked files unchanged.
2. Have the operator prepare the locked dependencies and declared Playwright browsers in that same checkout. Use the project's approved package manager and the Praxis preparation process for its worker-local browser copy. A global browser or a copy from another worker cannot establish that receipt.
3. After preparation succeeds, choose **Retry verification** on the original result. Confirm that the run ID stays the same and review the new application and cleanup status.

For future assignments, select **Reuse compatible downloads with the same package manager** before approval to run preparation automatically. Changing this setting leaves existing checkouts unchanged.

Archive the completed task in Hermes after reviewing its result, then refresh Manager. Praxis evaluates checkout cleanup after observing archive and release for the exact run. Modified, unpublished or unverified work stays available.

For a committed result, review the merge in the destination repository and make its exact commit and destination ref available in the registered local repository. Open the archived ticket in Kanban, select **Release the merged checkout**, and confirm the full merge SHA and destination ref for that exact run. Praxis verifies that the two-parent merge includes the verified Worker commit as its second parent, preserves a complete Worker HEAD history, and is still present on the specified destination. A squash, rebase, altered checkout, incomplete history, or unconfirmed merge leaves the checkout retained. The ticket keeps its verification, archive and checkout release receipts.

### Coordinate a task

**Settings → Workspaces → Coordinated tasks** is off by default. Enable it for the selected workspace and choose one to four concurrent attempts. Praxis holds a slot during preparation, dispatch, and native work. An unresolved dispatch or unverified preparation resources keep the slot reserved. The existing application verification setting separately limits owned application and browser resources.

In **Manager → Delegate a task → Plan collaboration**, choose one registered checkout and exact base, name the integration and verification owner, and give each worker a responsibility and disjoint Git paths. The selected profile needs a qualified local terminal and Git as well as file tools. Request each attempt and approve its scope in Activity. Hermes schedules the roles in separately writable worktrees. A failed settled attempt can be replaced with a new approval, up to three attempts per role. Direct edits to native cards remain Hermes-owned. When Praxis sees a previously released card running or cannot confirm its settlement, it counts that card against capacity and blocks a replacement for the same role.

Each successful worker can hand off one clean commit from the approved base, or that unchanged base. Manager displays the run and reviewed commit, reported facts, decisions, messages and evidence alongside entries recorded by the local operator. Recent cards and active plans fit the desktop response limit. The complete handoffs remain in local records. After every worker settles, review the handoffs and request approval for the integration owner. The owner combines the exact commits in a separate checkout, and Praxis checks the combined changes before starting owned application verification. Manager and Overview show the verification and retention state. Archive each reviewed role in Hermes and refresh to evaluate its checkout.

After Hermes owner qualification, Praxis rechecks the selected workspace, exact worker run, verified checkout, board identity, and current Activity approval before invoking the archive. A changed scope invalidates the request. The matching Hermes receipt confirms the archive and keeps the run history available.

Role briefs list the environment Praxis uses to qualify Git. Apply it to each role Git command, including the coordinator's cherry-pick, so materialized bytes follow the same repository-local settings and `.gitattributes` during work and verification. Use `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=NUL` on Windows or `/dev/null` on other platforms, `GIT_TERMINAL_PROMPT=0`, `GIT_NO_REPLACE_OBJECTS=1`, and `LC_ALL=C`. Set these variables only for the Git child process.
### Conditional triage recovery on managed Windows x64

The managed Windows x64 setup packages Hermes `0.23.5+praxis.owner.7` from the exact upstream archive and reviewed local extensions in [`scripts/vendor/hermes-owner-recovery`](../../scripts/vendor/hermes-owner-recovery). The release pin records the archive, reviewed owner sources, helper and owner dependency hashes. Setup probes conditional triage, held-card adoption, settled-run archive, conditional worker messages and reviewed worker stop in an isolated home after dependency installation. Runtime checks the manifest and helper against the reviewed package. The helper loads the pinned owner modules directly from their verified source bytes. Qualified owner.2 supports needs-input triage, owner.3 adds held-card adoption, owner.4 adds settled archive, owner.5 adds repeated transient triage, owner.6 adds conditional message append, and owner.7 adds reviewed stop.

The conditional message owner accepts a reviewed descriptor with the canonical native board, card, latest active run, live local claim fingerprint, approval digest, author principal and up to 1000 plain-text characters. The native transaction checks the run and lease before recording one card comment and its queued receipt. Replaying the same descriptor returns the original receipt. The comment stays in native card history and a queued receipt confirms the write to that history. Worker consumption and acknowledgment require separate evidence. Manager messaging still needs to bind the descriptor to effective authority and Activity approval before invoking the owner.

The stop owner reserves the exact current run before using Hermes's authenticated local session control. It rechecks the approved claim, owner epoch, generation, and both native process identities at the call boundary. The dispatcher defers reclaim for that reserved attempt. A separate observation confirms that the same admission ended as interrupted and the recorded processes exited. The original card stays held, its run records the interruption, and the checkout and retry budget are retained. Replaying an observation reconciles that request without sending another stop.

The settled-run archive adapter requires a durable approval descriptor with the exact native board, card and latest completed run. The owner checks that the worker settled and then records the archived card and receipt in one transaction. Replaying the same descriptor returns the receipt after a restart. The run history and checkout are retained by the archive transaction. Praxis evaluates checkout retention separately.

An enrolled prepared assignment can carry a server-owned binding to the held native card and its confirmed intake receipt in the selected workspace. The ordinary Activity approval binds that enrollment. Dispatch persists the adoption identity before asking Hermes to adopt the card. The owner verifies the original intake, assignee, prepared branch and exact source revision under its write transaction. It retains the title, body and intake key, records the approved prepared instructions separately, and uses the native parent-state gate to release the same card to scheduling. Recovery reads the same durable receipt and native run. A refused or uncertain adoption keeps the original allocation and the same card identity.

The local `HermesKanban.triageOwner` adapter returns its conditional triage capability, package version, upstream revision and owner SHA-256. Reviewed Manager resume supports qualified owner.5 through owner.7 for both needs-input and transient holds. The native transaction checks the original card, latest held run, physical checkout identity and qualified worker defaults. Card overrides for provider, model, effort, skills, runtime, goal, workflow or completion policy cause refusal. The retry ceiling must match the earlier prepared enrollment. Ordinary prepared submission sets one retry, while held-card adoption preserves the default. Earlier owners still report their qualified capability.

Activity admission remains the caller's responsibility. Before requesting approval, capture the physical directory identity through `checkoutIdentity(canonicalPath)`. Pass the admitted `{operation, scope, digest}` to `releaseAdmitted` from the local approval path. `operation` is an opaque idempotency ID. The exact `scope` contains the canonical `board` database path, `card`, integer `prior` run, `title`, `body`, `receiver`, canonical `checkout` directory, `checkoutIdentity` (Windows volume and file ID), `blockKind`, `maxRetries`, complete `reason`, and printable `guidance` of at most 512 UTF-8 bytes. Legacy owner scopes without `blockKind` have needs-input semantics. Compute the lowercase SHA-256 of UTF-8 compact JSON for `scope` with sorted keys, unescaped Unicode and no trailing newline. Reconcile a lost response with the matching native record.

Praxis fingerprints the retained Git checkout during Activity review and again after claiming the approval, immediately before sending the native release. A changed fingerprint refuses release and preserves the operator's files. The native owner holds the physical directory identity and checks the card and run inside the Hermes SQLite transaction. Git contents and the SQLite transaction have separate boundaries. An external file edit after Praxis finishes its final Git read can still occur before the native dispatcher starts the worker.

The receipt `{operation, digest, card, prior, released:"todo"}` records release. Hermes evaluates dependencies and owns the next claim. A matching replay returns the original receipt even after the next claim. A `denied` result leaves the card unchanged. On `uncertain`, reconcile the identical admission before considering a new one. The owner verifies the physical checkout identity while holding directory handles through commit. Paths containing reparse points or unavailable directory identities are refused. The native operation requires a settled local attempt. A historical PID still in use conservatively prevents new release.

On Windows x64, open Manager's prepared delegation panel to review a settled repeated needs-input or transient block. A transient failure must have entered native triage through the repeated block loop. The held card shows the original task, assigned role, Hermes attempt and recorded reason. Enter recovery guidance and choose **Request resume review**. Open Activity to see the same card and attempt, the original Jira issue ID when linked, and the proposed guidance. **Approve once** admits that exact resume. Changing the selected scope, checkout, Jira association or card invalidates the approval. Denying or letting the approval expire leaves the card in triage.

The original checkout, task body and worker assignment remain in use. Manager does not create another native card. Hermes advances the released card using its existing dispatcher. Activity retains the held attempt and can read the original owner receipt after a restart. The prepared Jira status mirror reads back the new status on the existing linked issue once the card becomes ready or running.

For a first needs-input block that names a retained checkpoint and the exact native run, Praxis can recover the question when one authenticated Worker question matches the same card and prior claim. The checkpoint must belong to the original approved assignment and match the stored receipt bytes. Owner.9 introduced this capability. The next **Request resume review** preserves the original message review and requires a fresh Activity approval before Hermes can continue.

After a repeated needs-input block, a settled Worker can receive a reviewed answer when the latest native block identifies one authenticated question and that question names a retained checkpoint from the same attempt or the immediately preceding one on the same card. The materialized source and changed paths must still match that capture. **Install recovery upgrade** in System health qualifies owner.10 alongside earlier reviewed companions. Manager requires the exact answer before creating a new **Request resume review**. Activity approves the answer separately and can show its authenticated acknowledgement from the first successor. Generic triage retains its guidance review when no exact Worker question is bound to the hold.

For disposable qualification, use an approved Hermes Python environment on Windows and Node 24 from the workspace. Run `python -I -B scripts/vendor/hermes-owner-recovery/qualify.py <absolute-D-drive-path-to-pinned-Hermes-tar.gz>`. It extracts the verified archive in a fresh directory, checks the stock refusal, applies the same package assembly used by setup, and verifies the native transaction with two SQLite connections and fresh processes. Controlled native claims provide attempt evidence without provider workers. For an end-to-end adapter test on a freshly prepared disposable managed-runtime root, set `QUALIFICATION_ROOT` to that root, `QUALIFICATION_SOURCE` to the verified extracted source inside it, `HERMES_HOME` and `HERMES_KANBAN_HOME` to its newly created `profile` directory, and `QUALIFICATION_CHECK_ADAPTER=1`. Run `scripts/vendor/hermes-owner-recovery/owner_checks.py` with the managed `.venv/Scripts/python.exe` using `-I -B`. This additionally exercises the production adapter against the disposable owner board.
