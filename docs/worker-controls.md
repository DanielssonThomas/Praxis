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
| Archive a settled task and retire its Overview attempt | [Prepared worker completion](hermes-worker.md#request-prepared-work-from-manager) uses reviewed archive. The existing Kanban owner prepares the exact admission, invokes the Hermes review extension, then observes the matching receipt. | Keep archive behind its existing approval and native receipt. Use [PAX-75](https://thomasdanielsson03.atlassian.net/browse/PAX-75) for Overview retirement and [PAX-76](https://thomasdanielsson03.atlassian.net/browse/PAX-76) for checkout retention. |
| Inspect scope or a refusal | `inspect_worker` reads an explicitly granted session and native snapshot when available. `list_worker_reports` adds recorded evidence. Overview shows known scope and freshness in its own projection. | Combine current workspace discovery with durable authority before exposing broader mutable operations. Report scope denial independently of missing or disconnected native state. |

[PAX-89](https://thomasdanielsson03.atlassian.net/browse/PAX-89) tracks the remaining controls. Before admitting a managed mutation, require the current fence from [PAX-74](https://thomasdanielsson03.atlassian.net/browse/PAX-74), the exact workspace-owned attempt, and any required operator review. Revalidate at the owner and after reconnect. Verify stale authority, cross-workspace denial, duplicate requests, and native request versus confirmation on the installed target.

In Kanban, open the active ticket and choose **Request stop review**. In Activity, check the ticket and run before choosing **Approve once** or **Deny**. Activity shows **Stop requested** while Hermes settles that attempt. Reopening Activity reconciles the original request when the owner records exit. The card stays held for review and Hermes retains the checkout and retry budget.

On an eligible active prepared ticket, use **Worker message** and **Request message review**. Activity shows the exact run and note for approval. **Message queued** means Hermes recorded the note on the card. Worker delivery remains unverified. When the ticket is held for input, open its existing review in Manager to inspect the recorded reason and request an eligible resume.

The current managed Manager can also call `request_prepared_worker_review` when its operator-owned MCP grant includes the selected workspace and requested operation. Use the exact `sessionId` and active `runId` from worker inspection. Supply a `submissionId` for retries and the exact message text when requesting a note. The receipt contains a pending review ID. Activity checks the current Manager grant and native scope before approval and dispatch. A replaced Manager’s unapproved request requires a new review from the current Manager.
