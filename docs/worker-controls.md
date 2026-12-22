# Worker reports and controls

Praxis registers task and session identities and owns its operational report journal. Hermes owns its API runs and its Kanban board, including Kanban run identifiers. Use the exact binding for each surface. Distinct attempts can carry the same ticket label.

## Read recorded reports

`list_worker_reports` takes a `sessionId`, an optional `limit` from 1 to 20 with a default of 10, and an optional `before` cursor. The MCP principal needs the exact session and its associated task in its grant. Reporting permission is independent and can stay disabled for a reader.

The result contains `taskId`, `sessionId`, and the recorded reports with ID, phase, reported time and message. Use `nextBefore` for the older page of the same session. Pages use newest-first journal order. The worker supplies the displayed event time. An authorized attempt with no reports returns an empty list. A cursor can only identify a report recorded for that exact session.

The `question`, `blocked`, `progress` and `result` phases represent worker statements. Execution state and operator approvals use their existing stores and receipts. See [PAX-92](https://thomasdanielsson03.atlassian.net/browse/PAX-92) for the read-only delivery and [PAX-73](https://thomasdanielsson03.atlassian.net/browse/PAX-73) for workspace-owned session discovery.

## Owner boundaries for control

| Operation | Current Praxis path | Managed Kanban follow-up |
| --- | --- | --- |
| Message or reply to a question | [Manual session control](overview.md#manual-session-control) can steer an exact eligible Hermes API run and confirm delivery against its transcript baseline. Workers can record questions through MCP. | On Windows with a qualified native message owner, request Activity review for a note on the exact prepared Kanban attempt. Activity reports the durable queued receipt and distinguishes it from worker delivery. Use the existing held-ticket review when Hermes reports that a task needs input. [Hermes Kanban](https://hermes-agent.nousresearch.com/docs/user-guide/features/kanban) |
| Stop or cancel | [Activity approval](approvals.md#decisions-and-native-outcomes) binds an API run and rereads scope before requesting its stop. A native acknowledgment can indicate stopping. The settled native observation confirms the outcome. | On Windows with the qualified owner.7 package, a selected-workspace ticket can request Activity review for its exact active prepared run. The review binds the native claim, owner epoch, generation, and process identities. A distinct terminal receipt records the interrupted run and the retained checkout. |
| Archive a settled task and retire its Overview attempt | [Prepared worker completion](hermes/worker.md#request-prepared-work-from-manager) uses reviewed archive. The existing Kanban owner prepares the exact admission, invokes the Hermes review extension, then observes the matching receipt. | Keep archive behind its existing approval and native receipt. Use [PAX-75](https://thomasdanielsson03.atlassian.net/browse/PAX-75) for Overview retirement and [PAX-76](https://thomasdanielsson03.atlassian.net/browse/PAX-76) for checkout retention. |
| Inspect scope or a refusal | `inspect_worker` reads an explicitly granted session and native snapshot when available. `list_worker_reports` adds recorded evidence. Overview shows known scope and freshness in its own projection. | Combine current workspace discovery with durable authority before exposing broader mutable operations. Report scope denial independently of missing or disconnected native state. |

[PAX-89](https://thomasdanielsson03.atlassian.net/browse/PAX-89) tracks the remaining controls. Before admitting a managed mutation, require the current fence from [PAX-74](https://thomasdanielsson03.atlassian.net/browse/PAX-74), the exact workspace-owned attempt, and any required operator review. Revalidate at the owner and after reconnect. Verify stale authority, cross-workspace denial, duplicate requests, and native request versus confirmation on the installed target.

In Kanban, open the active ticket and choose **Request stop review**. In Activity, check the ticket and run before choosing **Approve once** or **Deny**. Activity shows **Stop requested** while Hermes settles that attempt. Reopening Activity reconciles the original request when the owner records exit. The card stays held for review and Hermes retains the checkout and retry budget.

On an eligible active prepared ticket, use **Worker message** and **Request message review**. Activity shows the exact run and note for approval. **Message queued** means Hermes recorded the note on the card. Worker delivery remains unverified. When the ticket is held for input, open its existing review in Manager to inspect the recorded reason and request an eligible resume.

The current managed Manager can also call `request_prepared_worker_review` when its operator-owned MCP grant includes the selected workspace and requested operation. Use the exact `sessionId` and active `runId` from worker inspection. Supply a `submissionId` for retries and the exact message text when requesting a note. The receipt contains a pending review ID. Activity checks the current Manager grant and native scope before approval and dispatch. A replaced Manager’s unapproved request requires a new review from the current Manager.

## Stop a standalone worker from the local operator MCP

If the submitting client loses access, the local operator can still request a stop. Leave the client revoked.

1. Find the original assignment in `workers`. Verify its workspace, request and current running attempt. For an adopted ticket, use **Request stop review** in Kanban.
2. Call `request_stop` with that `workspaceId`, original `requestId`, exact `runId` and a new UUID as `submissionId`. Keep the UUID. This opens a review only. A matching request returns the same review while the run is active.
3. Inspect the returned review ID in Activity. Check the worker card and run, then choose **Approve once** or **Deny**. Never repeat an approval to recover a missing response.
4. **Stop requested** means the worker may still be running. Reopen the original review until **Exit confirmed**, then inspect the retained checkout. If the run changed or a reply was lost, check Activity and refresh the worker before taking any further action. Manual control must be released by its owner first.

## Reply to an active prepared worker question

The local operator can use `questions` with the selected `workspaceId`, delegation `requestId` and active native `runId` from worker events. A page may contain only progress reports and show no questions. Continue using `nextBefore` as `before` until the cursor disappears. A refused or unavailable read leaves the question state unknown.

Use `request_answer` with those same identifiers, the exact `questionId`, a new submission UUID and a short `message`. Keep that UUID for retries. Inspect the returned review in Activity before deciding. Check the original question and the complete proposed reply, including the acknowledgement instruction. Workers on standalone assignments can receive a reviewed answer to an authenticated question on that run. Other messages require an eligible adopted card.

Recheck Activity after any interrupted response. A pending review has no delivery receipt. Only `worker_acknowledged` confirms the worker read the reply. If the run ended, inspect its final outcome and any available recovery review. Do not send the answer to a different attempt.

A prepared worker can record a question with `report_worker` on its live attempt. Praxis binds the question to the reporting reservation, workspace, native run and current claim. The Manager finds that attempt with `inspect_workspace_worker` and supplies its exact `workspaceId` and `sessionId` to `list_worker_reports`. The workspace-scoped result contains active questions and their reply states. Older unbound reports retain their original task and session permissions.

The local operator provisions `workerControl` on the existing configured Manager entry in the managed profile's `authority.json`. Follow the [authority file instructions](mcp/README.md#prepared-worker-review) and grant only `message` for the intended workspace. Keep the existing principal, credential digest and unrelated grants. Avoid adding static task or session access for the reporting reservation. For read-only presentation, use the separate `worker_question` presentation grant.

Request a reviewed message with the exact `questionId` from the worker report. Activity shows the answer and original question ID. The operator checks both before approving or denying. A denied review leaves the question open. A native queued receipt changes the question to `queued`. After the worker reads the answer on that same run, it calls `report_worker` with phase `progress` and the exact `replyId` supplied in the note. Praxis then reports `worker_acknowledged`, and Activity shows which run acknowledged the reviewed answer. Ordinary progress reports and unrelated notes leave this state unchanged. A later native attempt starts with its own question scope.
