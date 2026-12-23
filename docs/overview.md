# Session overview

Run `/overview` or `/o` from Manager. The desktop opens **Active** and shows up to ten sessions per page. Choose a view to start at its first page.

- **Active** shows running and dispatchable work. When it says **No active sessions**, check **Needs attention** for work waiting on you.
- **Needs attention** explains held, blocked, failed or uncertain attempts. Check the reason, then expand the session before deciding whether to intervene. An outstanding control stays accessible.
- **History** keeps verified completions, confirmed stops, dismissed attempts and replaced failures available for review.

A verified completion, confirmed stop or released archive can stay in **Needs attention** when a question has no recorded reply or the worker never confirmed it received one. Review the question and any reply in Manager. That run has ended. A released checkout is no longer available. Check the result or retained checkout before starting new work. A current question or a request to resume a blocked worker has its own review. Follow the current prompt in Manager or Activity.

Expand an inactive failure and choose **Dismiss to History**. To undo, expand that attempt in **History** and choose **Restore to Needs attention**. This changes the display only. It never stops a worker, removes a checkout, releases a credential or updates Jira. A new review, question or change in the attempt can bring it back. If the attempt changes while you act, refresh and check the new reason.

**Open verified run** opens the later successful attempt for the same collaboration plan and role. A similar title or shared ticket alone cannot move a failure into History. If the later verification is no longer current, review both attempts again.

Through operator MCP, read the pane's `preference` object and send it as the input to `overview/preference`, changing only `dismissed` to true or false. Keep the outer workspace the same. Read the updated counts and revision before another action.

Counts reflect the selected workspace before pagination. A source warning means the results are incomplete. Choose **Refresh** to check again. Changing views has no effect on dispatch, retention or cleanup.

Each page is a live read. If counts change or a session appears twice, refresh and check the pages again before reporting totals. Match sessions by ID. On Windows, an earlier worker can appear in **Needs attention** while Praxis verifies whether its process ID was reused. If the check is inconclusive, leave the process alone and review the original session in Activity.

Each pane shows a session name or task title, observed status and the latest available output. When two names on the page match, look for **Session ending in** below the title. The same ending identifies the Expand and Collapse buttons to screen readers. Match it to the full session ID in the expanded details before taking action. Expanding another pane closes the previous one.

The operator MCP `read` tool accepts `view: "overview"`, `overviewView: "active"`, `"attention"` or `"history"`, and a positive `page`. Omitting `overviewView` preserves the original workload projection used by `follow`.

Overview uses the local [operator and Hermes configuration](approvals.md). Add the native `assignment` handle for each session to its grant in the [MCP authority file](mcp/README.md). The local store supplies the registered task and session identities. Credentials stay on the host.

Set `PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID` to the configured manager principal from that same authority file. The most recent unresolved session-targeted activity from that principal highlights only its matching visible pane. The highlight clears when the activity resolves. If the Manager identity is missing or its grant changes during a read, Overview hides the highlight. Open **Activity** to review pending requests. If Activity itself is unavailable, check **System health** and try again. A missing highlight alone does not mean the queue is empty.

Native output reads resume from the recent event sequence. Hermes can expire an unconsumed buffer. Overview reports unavailable output or an omitted prefix when the native stream cannot supply the full excerpt. An authoritative final receipt supplies available terminal output. Native usage is displayed when the run reports it.

When authorized Overview inspection observes reported usage for an exact settled run, Praxis saves the measurement once for local reporting. The expanded pane flags a persistence conflict or failure alongside the native result. [Local Reports](reports.md)

After Hermes confirms completion for an exact task, session and run, the pane retires on refresh. Manual control or an outstanding write fence keeps the pane accessible until control is released. After a host restart Praxis checks the native owner again. A new run for the same session has its own lifecycle. Failed, blocked and unavailable runs stay visible.

After building, set `PRAXIS_HERMES_BIN` and run `npm run test:overview:live`. The target fixture exercises the mounted Manager view, ten real Hermes runs, native output, the reported tokens chart, Chromium motion preferences and a configured manager principal submitting its action through native MCP. The full Manager conversation is tracked in [#8](https://github.com/DanielssonThomas/Praxis/issues/8).

## Manual session control

Overview starts in read-only mode. An operator can expand a running native session and choose **Take over** when the authority file enables `operatorCanTakeover` on its exact assignment. Keep the local operator credential separate from MCP principal credentials. The native Hermes bearer remains on the local Praxis host.

While manual control is active, the operator can send a bounded plain-text instruction through the native Hermes steer API. Hermes still owns model execution, tool permissions and any runtime approval. The shared Praxis store holds the exact session's scoped native mutations, including an otherwise approved `session.stop` request. Read-only inspection and other sessions remain available. The manager process can be offline.

Hermes acknowledges guidance before it can prove delivery. **Return control** waits for a matching user message after the recorded transcript baseline. A wrapped Hermes steer row confirms delivery at a tool boundary. A matching plain row in a terminal run confirms transcript recording. Praxis keeps control in manual mode until either proof is available. In the verified Hermes release, a delivered steer can become durable at the next transcript flush or at run completion. The pending state survives a Praxis host restart. Once confirmed, the ordinary scope and approval rules apply to the resumed session. Each new guidance submission waits for verification of the preceding one.

Praxis holds the automated fence when a native write might have been dispatched and no authoritative result is available. The approval claim and fence are stored together, and known settlements release the fence in the same transaction. A crash after claiming an action or losing the native response may leave the session fenced for this assignment. Read-only inspection remains available. Praxis reads back to the recorded transcript baseline across consistent native pages. If the receipt, assignment or page boundary is unverifiable, manual control stays active. The current automated write surface is a scoped session stop. Automatic text guidance remains a manager integration gap.

Build and run `npm run test:control:live` with `PRAXIS_HERMES_BIN` pointing at Hermes. Set `PRAXIS_TEST_CHROMIUM` if using a system Chromium. The fixture uses a real v0.23.3 worker, a real manager MCP request and an isolated loopback provider. It verifies that an early handback fails, the worker remains active through verified handback, and the ordinary approved stop then reaches the native worker.

## Native desktop Overview

In the packaged desktop, open **Overview** or run `/o`. A verified device session opens the view directly. For a manual connection, enter the local operator credential. The bridge keeps verified access in memory until you lock the view or close Praxis. Session output distinguishes an unavailable or truncated replay from live text. Expanding one worker collapses the previous one. Overview reconnects to registered sessions after Praxis reopens.

For a prepared worker, expand its card to see the Git source, preparation phases, application check and retention. When the declared application passes verification, Manager shows the verified URL and artifact directory. A recorded closed application has finished its owned processes, so use the retained artifacts to review that run. After review, archive the exact Hermes task and refresh to evaluate its checkout. A prepared attempt leaves active Overview when Hermes confirms the worker has settled and Praxis has verified that exact successful run, or after the archived checkout is released. Its operational record remains in history. Unpublished, modified or unverified work remains available. [Prepared worker results](hermes/worker.md#request-prepared-work-from-manager)

An approved [direct Codex assignment](codex-worker.md) appears on the same Overview pages. Its expanded details show the Codex run identity and any reported usage. The independent worker records the latest bounded observation so the window can reopen to the same run. Codex uses a read-only pane with its control availability shown explicitly.

An exact completed Codex run leaves the active pages once Praxis has retained any reported usage. Its recorded result remains available for review. A usage storage error keeps the pane visible for investigation. Failed, interrupted and unknown runs also stay visible.

## Daily plan dispatch

In an unlocked Manager, enter `/daily` to open the plan beside chat. The current-time marker and observed run times use the plan's configured time zone, or the host's local zone when no plan is configured. Expected finishes are labeled as forecasts. **Refresh plan** reads the latest workspace observations. Close the panel with its button or Escape while focused inside it to return to the composer. The full **Daily plan** page remains available from Overview.

The operator can enable dispatch for the selected local workspace by placing `daily-plan-dispatch.json` beside the operational database named in the host's MCP authority file. Keep the file in the operator-controlled application directory outside the worker workspace. When the file is absent or invalid, the plan stays read-only.

The version 1 file takes the following trusted inputs. Use exact identifiers from the registered workspace and its local ticket intake receipts.

| Field | Value |
| --- | --- |
| `version`, `enabled`, `workspaceId` | `1`, a Boolean opt-in, and the selected workspace ID |
| `zone`, `opensAt`, `closesAt` | IANA time zone and two UTC ISO 8601 instants for a window of up to 24 hours |
| `lane` | The name of the selected prepared Hermes profile |
| `budget` | A stable `period`, three-letter `currency` and integer `allowanceMicros` |
| `tickets` | Candidates with `ticketId` as `<board>:<native card>`, registered `repositoryId` and `checkoutId`, exact base ref and commit (`base` and `revision`), repository-relative `paths`, `acceptance` lines, integer `priority`, estimated `minutes` and integer `costMicros` |
| Optional ticket fields | `dependencies` and `integrationGates` use the same ticket IDs. `contracts`, `lockfiles`, `migrations` and `exclusiveTests` declare additional shared resources. |

Select an eligible original held ticket and choose **Request dispatch review**. Activity shows the original card, checkout, lane, scope and spend ceiling before **Approve once**. Praxis checks the plan again before reserving the lane, ticket, resources and budget together. Hermes releases the original native card under its existing conditional adoption operation.

For two parallel workers, use `version: 2` and a `lanes` array with two distinct, qualified prepared Hermes profiles. Keep both profiles eligible in the native Hermes dispatcher. Each lane needs its own review, exact local held card and physical checkout. The default Manager worker preference continues to apply to ordinary Manager requests. A shared resource can delay a ticket, and an integration gate opens only after the predecessor's exact result passes verification.

**Plan revisions** records changes to ticket scope, estimates and scheduling decisions for the selected window. The elapsed estimate uses the original card's latest forecast when available. The configured ticket ceiling controls the budget reservation for the approved lane. A candidate whose reservation still fits can retain its review when the shared allowance changes. **Native run timeline** shows observed Hermes start and finish times for the original cards, including recorded attempts before a retry. A free lane can offer another review while an unrelated worker is still running.

Refresh Daily plan after an interrupted request or restart. Praxis looks for the original native receipt before considering recovery. When the original dispatch host exited before recording a result, Praxis can replay the same owner operation if the approval is still current and the original held card, checkout, credential and plan still match. Hermes applies the same operation at most once. The reservation stays held while evidence is inconclusive. An exact completed run debits the held amount and keeps its card and run visible. A proven refusal before native start releases the hold and requires a fresh review for any later request.

In version 2 a confirmed terminal native failure keeps the original run visible, applies the reserved amount to the configured period and frees its lane. A pending native retry keeps the reservation. Dependent tickets still wait for verified success.
