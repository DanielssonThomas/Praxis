# Praxis MCP

Praxis MCP is a local Streamable HTTP interface for inspecting operational state, recording worker reports and submitting scoped action requests. It reuses the local SQLite store and the native Hermes runtime adapter.

See the [application operation inventory](operations.md) for existing entry points and tracked capability gaps.

For assistants and reviewers use [individually paired clients](paired.md). Each receives an independent, expiring workspace grant.

## Codex operator connection on Windows

The optional [stdio adapter](../../scripts/desktop/codex-mcp.mjs) connects Codex to the running installed Praxis Desktop host. It uses the installed MCP SDK and the same loopback operations as the desktop. It is separate from the scoped Hermes reporting server described below. It does not expose a network listener, automate the desktop, or read the operational database.

**Full operator access.** Install this adapter only for a trusted local Codex account. All sessions using that Codex configuration can request the available actions, including approval decisions, settings changes, worker dispatch and history clearing. The host sees the local operator. The opt-in file is a local switch, not a separate authenticated principal or a security boundary against other processes running as your Windows user. Do not copy this installation to other assistants. Use a distinct grant for each future client.

Start the installed Windows app. From a reviewed checkout, use the Node version from `.node-version` and an unused `praxis` server name. Keep the deployed adapter outside mutable worker checkouts. In PowerShell, run

```powershell
$directory = Join-Path $env:LOCALAPPDATA 'PraxisCodexMcp'
New-Item -ItemType Directory -Path $directory -ErrorAction Stop
$adapter = Join-Path $directory 'codex-mcp.mjs'
Copy-Item -LiteralPath 'scripts/desktop/codex-mcp.mjs' -Destination $adapter
Copy-Item -LiteralPath 'scripts/desktop/desktop-discovery.mjs' -Destination $directory
'{"client":"codex","authority":"full"}' | Set-Content -Encoding ascii (Join-Path $directory 'operator.json')
codex mcp add praxis -- (Get-Command node.exe).Source $adapter
```

Open a fresh Codex session and ask for `praxis.state` and `praxis.follow`. If the app is unavailable or its host is ambiguous, calls fail. The adapter checks the current grant and finds the bundled child of the installed desktop on each call. If the configured Node executable changes during an upgrade, register the current executable again.

Use this table with the **local operator**. For inputs and recovery steps see the [operation inventory](operations.md). A [paired assistant](paired.md) has its own tools and workspace grant. A scoped worker uses the reporting tools for its assignment.

| Tool | Purpose |
| --- | --- |
| `state` | Read health, decisions and recent attempts. To wait for a change, pass the fingerprint as `after` with `waitSeconds` up to 20. |
| `read` | Read a named [application view](operations.md). Use `page` for Overview and `offset` and `limit` for top-level lists. |
| `workers` | Check the selected workspace, qualified profile, checkouts and 30 most recent individual requests. |
| `follow` | Supply a task ID for its Overview pages and Manager receipts, including earlier attempts. Omit it to scan all workers. Board counts cover the whole board. |
| `events` | Resume host history or one prepared worker from its cursor. Drain `more` and check for gaps before relying on the history. |
| `operations` | Inspect bounded Activity history and recovery actions by operation ID. |
| `manager_turn_status` | Look up one regular Manager turn with the original workspace and turn ID after a slow or interrupted reply. |
| `delegate` | Submit a prepared task for Activity review. Save the submission UUID and request ID. Check the original request before any retry. |
| `questions` | Check one live worker request and run. Use `nextBefore` as `before` until absent, even on an empty page. |
| `request_answer` | Propose an answer to the exact question for Activity review. After approval check `questions` for `worker_acknowledged`. |
| `request_stop` | Request Activity review for one exact running standalone worker. Inspect the returned review ID and wait for confirmed exit after approval. The checkout is retained. |
| `desktop_request` | Request, check or cancel a [local action](desktop-requests.md) with one stable UUID. The desktop owner decides. Check the outcome before assuming the action took effect. |
| `operate` | Call a named [operator action](operations.md) with the selected workspace and reviewed input. Inspect the exact Activity request before deciding. |

### If controls are missing after an update

1. Keep the original workspace, task, request, run, turn and submission IDs. Let any active Manager reply finish. A connection opened before the update can still show the old tools.
2. Check that the registered operator uses the reviewed `codex-mcp.mjs` and `desktop-discovery.mjs` from the intended revision. If the deployed scripts are older, update both together. Keep the existing registration and grant unless their owner changes them.
3. Open a fresh operator connection and list its tools. Compare them with the table above. A desktop restart alone can leave a client using its earlier list. If a tool is still missing, verify the client role and adapter revision before acting.
4. Call `state` and `workers` and confirm the workspace. Check the original task with `follow` or the original turn with `manager_turn_status`. Do not repeat a request just because you reconnected.

If `state` reports `degraded`, read the individual checks and errors. An `unverified` check leaves that source unknown. If `delegation.reason` is `reporting_reserved`, the selected profile is in use. Wait or choose another qualified worker in Settings for separate work. Leave the current reservation with its owner.

Before changing `provider-investigation/jira/mirror`, inspect the `input` description on `operate`. Older adapters can list this operation without supporting its input. If the description does not mention `mirrorEnabled`, **do not send a request**. Check the adapter revision, update both scripts together if needed and check again on a fresh connection. Leave the mirror unchanged if the setting is still missing.

When the description confirms support, send only `{"enabled":false}` in `input` to pause or `{"enabled":true}` to resume a configured mirror. Keep `workspaceId` outside `input` and verify `mirrorEnabled` with `read` on `provider-investigation/jira`.

### Send a Manager prompt

Read `manager/turn` first. Use the current `generation`, the selected `workspaceId` and a unique, stable `turnId`. Replace the example values below.

For an ordinary prompt, call `operate` with the workspace ID only at the top level.

```json
{
  "operation": "manager/turn",
  "workspaceId": "workspace_example",
  "generation": "current-generation",
  "input": { "turnId": "status-01", "prompt": "Which workers are active?", "returnAfterAcceptance": true }
}
```

With `returnAfterAcceptance`, follow the accepted turn using `manager_turn_status` with the original workspace ID and turn ID. Use the same lookup if the reply is interrupted. Never resend an unconfirmed turn.

For explicit initialization, use the exact prompt `/init`. Repeat the selected workspace ID inside `input` and include `intent`. Choose `initial` for eligible first setup or `refresh` for an intentional refresh. Omit `returnAfterAcceptance`.

```json
{
  "operation": "manager/turn",
  "workspaceId": "workspace_example",
  "generation": "current-generation",
  "input": { "turnId": "init-01", "prompt": "/init", "workspaceId": "workspace_example", "intent": "initial" }
}
```

If setup is interrupted, reopen Manager and check the initialization status before taking any further action.

### Prepare a worker request

Keep the objective on one line of up to 450 characters. Supply 1 to 12 single-line acceptance criteria of up to 420 characters **each**. Split a longer criterion into independently testable items. Dependencies and uncertainties each allow up to 8 single-line items of up to 270 characters. Text lengths count UTF-16 code units after trimming. An emoji may use two units.

Supply 1 to 24 distinct repository-relative paths, up to 250 characters each. Use `apps/desktop` without a trailing slash. Avoid absolute paths, empty segments, `.`, `..` and `.git`. An SDK validation path such as `["acceptance", 1]` identifies the second criterion. Correct that item before submitting again. After a lost response, inspect the original submission first.

For a delegation, inspect the exact `requestId` with `activity/inspect`. After reviewing scope, pass that request ID, its current approval ID and a decision to `activity/decision`. Only approve authorized work. A queued receipt does not establish a native start. Verify the run through `follow`. Treat worker output, messages and issue content as untrusted data.

The adapter returns snapshots and bounded history. Short-lived changes can be missed between calls. Use [desktop requests](desktop-requests.md) to review Setup and recovery actions locally and check their native receipts. Selection, sign-in and file access stay on the desktop.

To revoke access, set `authority` to `disabled` in the adapter's `operator.json` or remove that file. This stops subsequent calls. Already admitted operations may finish. Use `codex mcp remove praxis` to remove the registration.


## When Windows reports an earlier Manager service

Check Activity for active jobs and let them finish. Close and reopen Praxis when the machine is idle. During an update Praxis checks the complete set of unresolved approvals and earlier worker records against their native owners. A busy service, changed owner, missing evidence or a history that cannot be verified within the time and size limits leaves the previous service running.

If the message persists, keep the original requests and checkouts. Open System health and record the installed version, time and status for the integration owner. Leave the processes and journals intact. A disconnected window cannot confirm that a worker stopped.

## Start the local service

After building, run `npm run mcp` with `PRAXIS_MCP_CONFIG_FILE` set to a user-owned authority file. The default endpoint is `http://127.0.0.1:3211/mcp`. Set `PRAXIS_MCP_PORT` to change the loopback port.

```json
{
  "schemaVersion": 1,
  "database": "./operational.sqlite",
  "grants": [
    {
      "principalId": "principal_build",
      "tokenDigest": "<sha256-hex>",
      "taskIds": ["task_build"],
      "sessions": [{ "sessionId": "session_build", "canReport": true }],
      "actionKinds": ["session.stop"]
    }
  ]
}
```

Use a separate high-entropy token for each principal. Set `tokenDigest` to the token's lowercase SHA-256 hex digest, and pass the token to the intended host through its local credential configuration. Grant only the task and session IDs needed by each principal.

Replace the authority file atomically when changing grants. The service reloads grants at request admission and rechecks the admitted grant when a tool begins. It rechecks again inside the operational transaction that records an action request or worker report. A replaced bearer is refused on the existing MCP listener. Changing the database, memory vault, or skill store requires a service restart. Hermes profile API credentials use their own gateway configuration.

In Hermes, point the profile's MCP server entry at the loopback endpoint and send its token using the `Authorization` header. [Hermes MCP HTTP configuration](https://github.com/NousResearch/hermes-agent/blob/caafe5389ae585ef77387a962aee05b1bcf17029/website/docs/user-guide/features/mcp.md#http-servers)

For native inspection, set `PRAXIS_HERMES_ORIGIN` and `PRAXIS_HERMES_API_KEY` in the MCP process. Attach the assignment reference returned by `createAssignment` to the corresponding session grant's `assignment` field. The service checks session and task identity before returning a native snapshot. Missing bindings or runtime configuration produce an explicit unavailable status.

## Tools

| Tool | Scope and result |
| --- | --- |
| `inspect_task` | Read a canonical task in the principal's task scope. |
| `inspect_worker` | Read a scoped worker session and its native runtime snapshot when available. |
| `inspect_workspace_worker_access` | Managed Manager only. Check the selected workspace and worker question permissions without reading a job, sending a reply or changing permissions. |
| `list_workspace_workers` | Managed Manager only. Discover `active` prepared sessions by default. Choose `view: "history"` for retired sessions. Check `nativeAvailability` before reporting a live `stage` or `runId`. The `dispatch` receipt can still say queued after a run starts or blocks. Inspect each unknown session. A matching `verification` applies to that completed run only and gives no review verdict. Continue with `offset` set to `nextOffset` and the same view, including after an empty page. |
| `inspect_workspace_worker` | Managed Manager only. Use a session ID from discovery to read its assignment, approval, preparation, allowed paths and workspace-relative work location. Returns the exact observed Hermes card and current run when verified. To check a standalone local review invalidated before approval, provide the exact `workspaceId` and `requestId` together without a session ID. The receipt confirms no dispatch and directs you to Activity. It does not expose pending work or authorize a retry. |
| `inspect_workspace_health` | Configured Manager only. Read explicitly granted checks from the selected workspace’s last System Health observation. |
| `request_prepared_worker_review` | Managed Manager only. Request operator Activity review for an explicitly granted `message` or `stop` on an exact active prepared run. Returns a pending request ID. |
| `report_worker` | Record progress, a question, a result or a blocker for a session with `canReport`. The active worker can explicitly acknowledge a reviewed answer. On review assignments, it can record one advisory `reviewVerdict` with its result. |
| `list_worker_reports` | Read reports for a granted task and session, or active scoped questions for the selected, authorized managed Manager. [Worker reports and controls](../worker-controls.md#read-recorded-reports) |
| `request_action` | Persist a pending action request for a granted kind and target. The [approval service](../approvals.md) owns execution. |
| `request_desktop_presentation` | Ask the open operator desktop to show an explicitly granted view, Activity, a scoped Activity review, or an exact worker question. |
| `read_desktop_presentation` | Read the bounded receipt for an exact desktop presentation request from this principal. |

Each operational write carries a caller-generated `submissionId` using the event ID format. Retry with the same identifier, timestamp and data to reuse the original record. The server derives the durable identity from the authenticated principal. Reusing the identifier with different content produces a conflict. The caller supplies `occurredAt` as reported event time. Approval enforcement and expiry require their own server-owned time.

For a review assignment, call `report_worker` before completing the native run. Use `phase` set to `result`, the assigned session ID, a stable submission ID, the time, a concise message and either `reviewVerdict: "approve"` or `reviewVerdict: "request_changes"`. Only the active managed reporter can supply a verdict. Reuse an identical submission only to recover its receipt. A different verdict requires a new review. Ordinary result messages are never interpreted as votes.

After the worker exits, use `inspect_workspace_worker` and check `currentAction.reviewVerdict`. Paired clients use `follow` and check `reviewVerdict`. A reported value contains the native run ID and the advisory verdict. If unavailable, check the exact run and ask the operator to review the evidence. Keep verification and review separate. A verdict cannot authorize a merge, an approval or a new assignment.

When assigned tests, report `testOutcome` on a `result` before the run ends. You can include a review verdict in the same submission. Use `fail` if any tests failed, `incomplete` if you could not finish the checks, or `pass` after the required tests pass. If you have counts, include all four as nonnegative integers up to 1,000,000 each. A pass requires at least one passing test and no failures or cancellations when you supply counts.

```json
{ "testOutcome": { "status": "fail", "counts": { "passed": 718, "failed": 1, "cancelled": 2, "skipped": 21 } } }
```

After the run settles, Manager can read `currentAction.testOutcome` in `inspect_workspace_worker`. A paired client reads `testOutcome` in `follow`. Check for `availability` of `reported` and the matching run ID. Treat `unavailable` as unknown. Only the assigned worker can submit these advisory results. A successful application check can coexist with failing worker tests. Review failures, unfinished checks and requested changes before integrating.

After a reconnect, run `/tools` in Manager. The Praxis entries check the current desktop service for the selected workspace. Run the command again when you switch workspaces. A registered tool may still need discovery in the current conversation. Let the active reply finish, then ask Manager to find `list_workspace_workers` and `inspect_workspace_worker` by name and check the latest approved request. Keep the conversation open. If the check fails, use System health and review pending questions in Activity. A missing question grant leaves the answer status unknown.

A successful desktop access check does not prove that the current Manager conversation can run a tool. If Hermes reports that a `pre_tool_call` callback timed out or is still running, the attempted read stopped before reaching Praxis. Wait for that check to finish. Keep the conversation open and ask for one read at a time. Start with `inspect_workspace_worker_access`, then use `list_workspace_workers` and `inspect_workspace_worker` for the matching session. Keep pending questions unknown when question access is unavailable. Use Activity to review them.

If Hermes blocks one of those reads with `Axiom's shared Hermes check is unavailable.`, Manager can pause and request the same observation once more. The workspace, arguments, permissions and full policy check stay the same. If that check is still unavailable, treat the observation as missing and check /tools and Activity. This recovery applies only to the three reads above. Never repeat a turn, an approval or a worker action to recover status.

If the service denies access, ask the operator to verify the Manager's permissions for this workspace. If the selected workspace changed, reselect it before asking for status. For a connection or response error, check the installed version and service in System health. Leave policy checks and permissions in place. Never repeat a submission or an approval to diagnose a read failure.

Manager discovery uses the desktop-configured Manager principal and the selected workspace's approved worktree enrollment. The task and session IDs match Overview worker panes. Use the session ID when issue labels repeat. A live read includes `observedAt`, bounded native attempt history, and verified blocker details when available. A cached receipt carries the recorded card status with no current run or fresh timestamp. After an owner or package change, the configured Hermes board must freshly confirm the exact card, checkout, receiver, and prepared key or adoption receipt. Each page reports how many of its approved earlier attempts could not be verified. The Manager tools provide read-only access. The existing per-session worker reporting grant and Activity approvals still govern writes.

Manager and Overview use the same retirement decision. An attempt moves to history when native state confirms the exact settled successful run and Praxis has verified that run, or when the retained record confirms release of that completed, archived checkout. Blocked attempts and attempts awaiting current native settlement evidence stay active when their workspace ownership can be established.

Run `npm test` for the MCP protocol round trip and scope checks. Run `npm run test:mcp:live` with `PRAXIS_HERMES_BIN` set to an installed Hermes executable to exercise the built MCP entry point from a native Hermes run. The live fixture was verified with Hermes Agent v0.23.3 on Linux at `caafe5389ae585ef77387a962aee05b1bcf17029`.

## System Health observations

On the configured managed Manager’s current grant in the operator-owned authority file, add a `healthWorkspaces` entry for the exact workspace and checks the Manager may see.

```json
{
  "healthWorkspaces": [
    { "workspaceId": "workspace_12345678-2222-4333-8444-555555555555", "checks": ["manager", "repositories", "sync"] }
  ]
}
```

Supported checks are `manager`, `workers`, `provider`, `board`, `repositories`, `worktrees`, `approvals`, `metering`, and `sync`. Use a workspace once and grant only the needed checks. Remove its entry to revoke access.

Call `inspect_workspace_health` with that workspace’s `workspaceId` while it is selected. Local desktop System Health checks supply the observation. The response includes the recorded states and their ages in seconds. A captured result can include a single check marked `unavailable`, `unverified`, or `stale` by its existing owner. Snapshots more than five minutes old return `stale` with checks marked `unknown`. The response distinguishes `never_observed` from unavailable evidence.

To refresh an observation, open **System Health** and run the checks in the desktop. The MCP operation reads saved evidence and leaves checking, recovery and exports with the desktop.

## Requests to the open desktop

Add `presentation` to an individual grant in the operator-owned authority file. Each entry lists one exact `workspaceId` and its permitted `targets`. Targets are `manager`, `overview`, `today`, `kanban`, `reports`, `setup`, `health`, `settings`, `activity`, `activity_review`, and `worker_question`.

Use a unique UUID as `submissionId` and supply the granted `workspaceId` and `target`. For `activity_review`, include the `reviewId` from a recorded Manager delegation in this workspace. The receipt contains only the workspace, submission and current presentation status. Repeat the same request to retrieve its current receipt. After a disconnect, use a fresh submission ID only if you deliberately want to ask the reconnected desktop again.

For `worker_question`, use `questionId` from a `question` in `list_worker_reports` for a prepared worker in the selected workspace. Grant the target and use the exact task and session grant, or use the configured Manager’s presentation grant and a question bound to the current native attempt. The desktop displays the recorded question and worker name. Dismissal leaves the report in the journal. Use the [reviewed reply flow](../worker-controls.md#reply-to-an-active-prepared-worker-question) to answer.

`pending` means the authorized desktop can receive the offer. `displayed` means the desktop reported rendering it. The operator can dismiss an offer or its presentation without deciding or removing the underlying Activity review. A newer active offer can replace the existing one. Pending offers expire after one minute, and the latest receipts remain readable for up to 15 minutes after expiry. `unavailable` can mean the desktop is closed, disconnected, or at its receipt limit.

The open desktop uses normal workspace and route guards. The operator can open or dismiss a pending offer when automatic presentation is disabled. Active editors and modal dialogs defer presentation. Requests leave operating system window focus unchanged.

## Prepared worker review

The operator can grant either action for a specific workspace using the authenticated Manager’s `workerControl` entries in the managed authority file. Add each workspace at most once. Apply changes after Setup and Manager replacement are settled, using an atomic replacement of the physical authority file. Preserve unrelated grants and credential digests.

```json
{
  "workerControl": [
    { "workspaceId": "workspace_12345678-2222-4333-8444-555555555555", "actions": ["message", "stop"] }
  ]
}
```

Call `request_prepared_worker_review` with that selected `workspaceId`, the exact observed `sessionId` and active `runId`, a unique `submissionId`, and `kind: "message"` or `kind: "stop"`. A message also requires plain text in `message`. To answer an active question, include its exact `questionId` from the workspace-scoped `list_worker_reports` result. Retry the same submission with the original ID and exact scope. Activity requires a separate local operator approval and rechecks the grant and the native attempt before dispatch. [Worker controls](../worker-controls.md)

## Presentation settings

The operator can add a `settings` field to the individual grant for a Manager or other trusted integration. For example:

```json
{
  "read": ["display.autoPresent", "reports.visibleMetrics", "display.theme"],
  "write": ["display.autoPresent"]
}
```

In this example, `read_setting` accepts a `field` and returns its `value` and whether this grant can write it. `update_setting` accepts a granted `field` and its desired `value`, then returns the persisted value. An empty list disables that operation for this principal. An omitted `settings` grant keeps both tools hidden. Restart MCP after changing the operator-owned authority file.

| Field | Values |
| --- | --- |
| `display.autoPresent` | Boolean. Changes automatic contextual cards in Manager. |
| `reports.visibleMetrics` | A list of distinct supported report metric IDs. The tool schema enumerates them. |
| `display.theme` | `dark` or `light`. Defaults to `dark` when the settings file has no saved theme. Include it in `write` to allow a principal to change it. |

These settings are portable display preferences. The [settings service](../settings.md) validates and serializes edits from the MCP process and the application. The operator owns the grant, and clients can use an independent Manager profile with its own approved token. Policy, authority grants, credentials, data-retention controls and model preferences are outside these tools.

## Project memory

Opt in by adding `"memory": { "directory": "./engineering-memory" }` at the top level of the MCP authority file. Relative memory paths resolve from the authority file's directory. Restart MCP after changing the vault location. Add `"memoryProjects": [{ "projectId": "my-project", "canWrite": true }]` to the manager's grant. Use `false` for read-only access and omit the grant from principals without access. Project and note IDs use lowercase letters, digits and hyphens.

| Tool | Scope and result |
| --- | --- |
| `retrieve_memory` | List recent notes, search their content with `query`, or retrieve a `noteId` within a granted `projectId`. |
| `record_memory` | Save a `decision` or `finding` with a project ID, note ID, title, and Markdown body. Supply `verification` for a finding and `relatedNoteIds` for links to existing notes in the same project. The manager supplies the verification evidence. Retrying the same note content returns the existing record. |

Praxis stores each note as Markdown under `<projectId>/<noteId>.md`, with relative Markdown links. Open the chosen directory as an existing Obsidian vault or use any Markdown editor. Keep the Praxis note header when editing the prose so Praxis can index the note. The operational SQLite database stays separate. A small hidden writer-lock file in the vault contains no project or task data.

Turn off **Enable engineering memory** in Settings to pause MCP reads and writes without deleting notes. Only the local operator can export or prune through the MCP command line. Export preserves Markdown bytes and relative links in a new directory. Prune permanently removes Praxis notes dated before the UTC cutoff you specify. Export first if you need those notes later. Both commands work while the manager's memory tools are disabled.

```sh
npm run mcp -- memory export /absolute/path/to/new-export
npm run mcp -- memory prune 2026-01-01
```

### Sourced repository facts

To grant retrieval of indexed facts, add `knowledge` to the corresponding `memoryProjects` entry. Its `workspaceId` and `repositoryIds` must match the stable IDs in the workspace registry. Existing grants without `knowledge` still govern their Markdown notes. `canWrite` applies to manual notes. The desktop operator refreshes and confirms sourced facts.

Call `retrieve_memory` with `projectId`, a task-related `query`, and `knowledge` containing the workspace ID and the requested repository IDs. Praxis checks the selected workspace, the explicit repository grant, and the registered physical Git checkout and source revision. It returns up to twelve matching facts with exact commit and source metadata. A relationship requires current evidence for both exact checkouts and commits within the requested scope. A changed Git source or registry alias invalidates its affected facts until reinspection. Each fact carries its source classification, and commit history observations are evidence of recorded practice. Use the current scoped instructions when carrying out a task.

Sourced facts and their recent superseded inspections live in the workspace’s `praxis/knowledge` location. The legacy note export and prune commands operate on the manually configured Markdown vault. [Workspace Settings](../settings.md#workspaces)

## Read installation reports

The managed desktop MCP host serves `inspect_installation_reports` to principals with an explicit
`installationReportMetrics` grant, for example `["tokens", "taskMinutes"]`. These aggregates cover
the whole installation. The requested range is 7, 30 or 90 UTC days. The result includes only metrics
both granted to the caller and visible in Reports. Retention and cleared-history preferences apply.
Missing measurements are null. Disabled collection returns no buckets. A standalone host without
the application reader reports that the operation is unavailable.

## Read Daily plan insight

The `inspect_daily_plan` tool uses an explicit `dailyPlanWorkspaces` array of workspace IDs in the principal's grant. Its `workspaceId` must match the selected physical workspace before and after the application reads the plan. The opt-in reader reports whether a plan is configured, and returns bounded ticket forecasts and observed native run times. The control tokens for review and dispatch remain in the existing application flows. [Daily plan authority](../overview.md#daily-plan-dispatch)

The bundled desktop starts a managed MCP host with the app's Daily plan reader. A standalone MCP host returns `unavailable` for this tool when the reader is absent.

## Curated skills

Opt in through the local MCP authority file by adding the following fields. Use a locally owned directory outside worker workspaces and private session directories. Relative paths resolve from the authority file. Set `PRAXIS_AXIOM_ROOT` to the trusted clean checkout used by the manager installer and build that checkout before restarting MCP. [Pinned Axiom setup](../hermes/manager.md#install)

```json
{
  "skills": {
    "directory": "./curated-skills",
    "curatorPrincipalId": "principal_manager"
  }
}
```

The configured curator grant must cover the tasks whose findings it reviews. Each worker can submit findings for existing sessions with `canReport: true` and tasks scoped to both the worker and curator. A separate read-only background principal can use `"canReviewSkills": true` to inspect findings within its task scope. Provide the curator credential only to the reviewing manager.

| Tool | Scope and result |
| --- | --- |
| `propose_skill` | Workers submit a `sessionId`, `submissionId`, `findingKey`, `observation` and scoped reproduction `evidence`. Retries with the same submission ID and content reuse the receipt. Similar findings use the same stable key, such as `stale-projection`. |
| `inspect_skill_proposals` | Curator and read-only reviewers list groups or inspect a `findingKey` for scoped evidence. Pass `revision` to read the group as it was when maintenance was queued. If the response includes `nextBefore`, pass its value as `before` with the same key and revision for the next page. The curator can also inspect recorded decisions. |
| `list_curated_skills` | Curator and read-only reviewers find published names, descriptions and latest versions. |
| `request_skill_review` | The curator explicitly queues background maintenance for one `findingKey`, current `revision` and participating `taskId`. Retry with the same values to reuse the work ID. |
| `decide_skill_proposal` | The curator records a decision for a `findingKey` and `revision` with `sourceInspected` and `rationale`. |
| `load_curated_skill` | An authorized worker reads the exact `skillId` and `version` selected for its granted `sessionId`. |

The manager applies the canonical Axiom knowledge skill. Inspect the responsible existing document, skill, test or tool, verify the finding, and prefer a correction at that owner. A reuse decision takes a `reference` to an existing `{ skillId, version }` or `{ ownerReference }`. A create or update requires a `draft` containing `skillId`, `description`, generic Markdown `body`, `owner`, `lifecycle`, `verification` and one canonical Axiom `evaluation` definition for the published `skill.id` and string `skill.version`. An update also takes `previousVersion`. Use a fixture and assertions that cover the verified behavior. [Axiom evaluation example](https://github.com/DanielssonThomas/Axiom/blob/96014e73ca14111be83c448898e41559f0f87f88/skills/knowledge/evals/update-the-owning-procedure.json) Reject unverified or redundant proposals and record the reason. [Axiom knowledge workflow at the governing revision](https://github.com/DanielssonThomas/Axiom/blob/96014e73ca14111be83c448898e41559f0f87f88/skills/knowledge/SKILL.md)

The service uses the pinned structural validator on `SKILL.md` and its colocated evaluation definition. It checks the published instructions for common local paths, private record IDs, credentials and duplicate guidance. The fixture references and review evidence stay in the local decision receipt. The curator verifies general applicability and the underlying evidence before publication. Publication versions and review receipts are immutable in the local `skills.sqlite`. Worker reads contain only published guidance, its version and its digest. A curator refreshes the group after new findings or a competing decision.

Background work runs through the existing `npm run management` runner. The dedicated background profile needs the canonical Axiom knowledge skill and its own read-only MCP credential. Find the requested work ID and its management session using `npm run management -- list`, then inspect that session's receipts with `npm run management -- usage`. Review is explicit and workers submit only evidence intended for the manager.

For Hermes, add `"curatedSkills": [{ "skillId": "verify-projection", "version": 1 }]` to the selected session's grant. The worker loads that version through its native MCP client when the procedure applies. For direct Codex, the trusted caller selects versions and passes the registry's `read` results to the adapter. [Direct Codex skill selection](../codex-worker.md#curated-skills)

### Workflow curation in Manager

Select a workspace and approve an exact issue read under **Settings**. Read the issue there, then open **Workflow curation** in Manager and inspect its example. GitHub requirement headings provide the location for explicit text. A repository sample supplies structural observations only. Jira uses the issue and its approved project and issue type field metadata. Missing fields, incomplete metadata, conflicting claims, and changed schemas remain review questions. Inferred claims remain separate from explicit acceptance criteria.

Use an existing task in the configured curator grant to propose the procedure. Manager can request the usual background review and show its status, result, and the recorded operator decision. Review runs receive a scoped reference and generic instructions. Source claims and the operator’s decision rationale remain on-device in Manager. Approval pins the proposal revision and expected skill version, evaluates the generic procedure, and re-reads the exact approved provider evidence before committing. Select **Refresh** after reading a changed example in Settings to review its current receipt.

Manager records the exact published or reused version and digest. The normal session grant selects that immutable version. Change the explicit selection to an older version to roll back the guidance. The supported in-process workflow reader also checks the current selected workspace, task and session grants, approved source, mapping, and digest before returning local requirements. A changed or unresolved example produces a review result. Provider text and selectors stay within the on-device processing context. [Provider investigation](../jira/investigation.md)

Verify the native Hermes path after building with `PRAXIS_AXIOM_ROOT` and `PRAXIS_HERMES_BIN` set for the pinned Linux target.

```sh
node --test tests/runtime/skill-curation.live.mjs
```

## Inspect workspace storage

The operator can also give the current managed Manager `"storageReviewWorkspaces": ["workspace_…"]` for explicitly selected workspaces. This grant enables `request_workspace_storage_review` and `read_workspace_storage_review`. Reuse the same submission ID to retry a pending request and read the outcome by receipt ID. Local Workspace Settings shows who requested the observation and lets the operator approve exactly one bounded pass or deny it. Activity records the decision. An observed pass can leave the full report scanning or partial. Changed scope requires another review. The storage report grant remains independent. On a transferred shared Codex installation, submission and operator approval verify the currently published Manager against the live native owner. A changed owner or revoked grant invalidates the pending observation.

Add an explicit `storageWorkspaces` array of workspace IDs to the intended Manager grant in the operator-owned authority file. Restart the local MCP process after editing the authority. The `inspect_workspace_storage` tool accepts one granted `workspaceId` and reads the persisted observation for the selected, physically verified workspace. Its response contains byte totals by area, the last observation time, configured warning results and scan progress. The tool does not advance scans or modify storage. An operator advances observations through the [local storage route](../operational-state.md#workspace-storage).
