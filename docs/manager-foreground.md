# Foreground manager

The local Praxis host streams a dedicated conversation with the selected [named Hermes manager](hermes/manager.md). Configure the manager's named `PRAXIS_HERMES_ORIGIN`, its local `PRAXIS_HERMES_API_KEY`, and the existing [operator token and MCP authority](approvals.md). The configured Hermes profile must match `manager.profile` in portable settings. Restart the shell after changing the configuration.

## Use the Manager view

Open **Manager context** beside the composer and choose **Manager operations** for delegation, workflow curation or locking. Choose **Close operations** to return to chat. Skill lookup history opens from the same context menu when an operation exists. **System health** remains available from the shell menu.

Open **Manager**, enter the local operator token, and type a message in the permanent command bar. Slash commands still navigate the shell while a reply streams. If a connection drops or you lock the Manager, open it again and choose **Reconnect** to resume the current turn. The open tab retains its conversation across view changes and stream reconnects. The operator token stays in memory and is cleared on lock or reload.

In the managed desktop, type `/<skill-name>` and send to load that Hermes skill in the current Manager conversation. Add optional instructions after the name, such as `/code-review Check the last commit`. Matching skills appear in the command bar as you type. Use `/tools` to see which toolsets are available.

Managed setup links the active Hermes profile’s skills, including its external skill directories. Hermes discovers newly added skills from those directories and applies its profile restrictions. Praxis refreshes the linked tool defaults and MCP settings when its local host starts.

In the desktop Manager, use `/reset` to start a fresh conversation on the configured named profile. Unlock Manager first. If a turn is still active or unresolved, settle it before retrying. A successful reset clears the displayed conversation, turn usage, and related cards. Hermes retains the previous transcript. New turns continue in the fresh session after reopening Praxis or restarting its local host.

A reset records the expected foreground generation and its replacement in the same local transaction. The desktop uses the generation from authenticated Manager history and keeps its reset identity when the host response is uncertain. On retry the host can read the original receipt before checking native connectivity. A new reset requires a reachable Manager and settled foreground and selected workspace initialization work.

With a verified selected workspace, the first turn in the fresh conversation receives its registered repository count and initialization status, with a reminder to inspect current work through the existing Praxis tools. The host checks the same named profile, selected workspace and physical workspace identity before sending this handover, including after a restart. The operator's displayed message shows the original input. For an uncertain first send, the host reuses its native turn identity and handover within the pinned Hermes replay window. After that window it retains the unresolved turn for reconciliation. Previous prompts and transcripts stay in their existing conversation.

Foreground reset only advances the local conversation pointer. A separate authenticated `POST /api/manager/replace` requests native authority replacement. Supply both the current `Praxis-Manager-Generation` and a stable `Idempotency-Key`. Retry an interrupted replacement with the same values. Praxis holds new foreground work until the verified native owner and detached MCP both admit the new credentials and refuse the previous credentials.

Native replacement requires an exact Praxis-managed nonshared multiplexer owner and its live detached MCP issuer. A standalone shared-Codex Manager and an external or unqualified owner return `replacement_unavailable` before starting a replacement. Ordinary foreground reset stays available through its existing route.
In the desktop Manager, the reply card shows a loading ring and active Hermes tool actions while the Manager works. The left composer button opens context details. Its ring shows how much of the window the latest model request used and changes color at 80% and 100%. The popup shows those context tokens separately from tokens reported for the last turn. The managed setup reads the selected Hermes session's saved usage and indicates when it finds recorded compaction. An estimated model capacity is labeled. The ring stays neutral until it has both a measurement and a capacity.

### When the local Manager stops responding

You can keep working in the other desktop views. Leave the current conversation and any approved worker requests in place. Check **System health** before sending a new request.

If an update leaves the earlier Manager service running, check **Activity** and **Overview** before closing Praxis. A message about unfinished work means the last update check observed a pending control, queued work, an application lease or cleanup. Let it finish. If Praxis could not verify a safe update, check **System health** as well. This warning alone does not establish that a job is running. Once no work is active, close and reopen Praxis. Check your original requests after reconnecting. Leave other processes running.

While the desktop is open, Praxis checks the gateways of its verified shared Codex setup managed by the Windows Hermes package manager every 30 seconds. When a connection is refused, it checks the local profile, service, runtime and native process ownership under the setup lock. Only a confirmed absence allows a launch. A timeout, authentication failure, pending transfer or unverified owner prevents it. A reviewed dedicated Worker dispatcher starts first.

Praxis waits up to 25 seconds for each launched gateway to respond. It makes one launch attempt until it observes a healthy gateway again. If startup fails, close and reopen Praxis after checking System health. Leave other processes running. Recovery keeps the existing profile and never resends your message. Check the original request and its history before deciding what to do next.

## Submit and receive output

Use an authenticated `HEAD /api/manager/turn` to check operator access. The valid setup responds with 204 and performs no native operation. Send `POST /api/manager/turn` with the local shell's exact origin, the operator bearer in `Authorization`, and `Content-Type: application/json`. A caller provides a stable turn ID and the prompt.

```json
{
  "turnId": "manager-turn-1",
  "prompt": "Inspect the current assignment and tell me what is missing."
}
```

A successful response is newline-delimited JSON. A `snapshot` record includes `runId`, the accumulated bounded `snapshot` and the runtime's `usage` report. Desktop snapshots can also carry the current `actions` and a scoped `context` measurement when available. Replace the displayed output with each snapshot. The stream ends at a terminal native status, or with an `error` record if native output becomes unavailable. A malformed or unauthorized request fails before the native turn starts.

Use a new turn ID for a new message. Resubmit the same ID with the original prompt to recover a turn after a disconnect within [Hermes's retention window](hermes/runtime.md). Closing the stream leaves the native turn running. The browser supplies neither a native session identity nor Hermes credentials. The dedicated Manager uses the task identity `task_foreground_manager` and starts in `session_foreground_manager`. The desktop submits reset through the authenticated `POST /api/manager/reset` route. The local host stores the active session and turn receipts per named profile in a Manager database beside portable settings. A turn ID from a prior conversation cannot be replayed into the new one. The authenticated desktop history and successful reset set the `Praxis-Manager-Generation` response header. For a retryable reset, supply the observed generation in that request header and a stable `Idempotency-Key`. A stale generation or reused key from another scope is refused. Unkeyed clients keep the existing one-shot reset behavior.

## Live state and actions

The manager reads live state through its installed MCP principal. Use the [MCP authority file](mcp/README.md) to grant specific tasks, sessions, and action kinds. Out-of-scope reads and requests are refused by MCP. The manager can report missing information explicitly. Background queue integration is tracked in [#18](https://github.com/DanielssonThomas/Praxis/issues/18).

A granted cancel intent records `session.stop` in Activity. The operator must approve the exact action before the existing approval service requests a stop. A granted `task.delegate` or `task.reprioritize` intent records its target in Activity. Those intents have no configured executor in this integration and Activity shows a refusal when reviewed.

## Verify

The [native manager fixture](hermes/manager.md#verify-the-setup) exercises the installed manager, its private stream in Chromium, a read through real Hermes MCP, and a separate running Hermes worker. It observes foreground output before worker completion, navigation and stable-ID reconnect, scoped action recording, and the exact approved worker stop. Its provider is scripted on localhost.

## Related tasks and workers

Manager can attach cards to a completed reply. In the shell environment, set `PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID` to the manager's exact principal in the same `PRAXIS_MCP_CONFIG_FILE` used by the [local authority](mcp/README.md). Cards use that principal's task and session grants, with the same scoped reads as the MCP tools.

The [manager profile template](../scripts/hermes/manager-soul.md) describes the optional footer for manager replies. The shell accepts up to four distinct task or session references at the end of a reply and reads details from Praxis and the bound Hermes run. Missing and unauthorized references both produce a generic unavailable card. Cards show the status observed when the reply finishes. Expand or dismiss a card in the conversation. In **Settings → Display**, clear **Show relevant cards automatically** to turn off cards on subsequent replies.

## Shared Hermes prepared dispatcher

Open Manager operations and choose **Prepared dispatcher** in an enrolled workspace to review a transfer of the shared Hermes Kanban dispatcher. This is a local operator action for managed Windows setups. The review requires two verified standalone profiles and a single Manager-owned dispatcher lock. It can retain unassigned or otherwise dormant cards when it proves matching routing rules, no runnable or scheduled work, and the same physical queue through the transfer. After approval, Praxis pauses both profiles and rechecks the boards and gateways before each graceful stop. For a dormant queue, Praxis holds the existing native tick locks while it drains the previous dispatcher. It restarts the Worker first, proves its exclusive native dispatcher lock, restarts the Manager, and releases only the pauses owned by the transfer.

If a transfer is interrupted, reopen the same workspace to review and resume from its recorded phase. Active, queued or scheduled prepared work, an existing pause, an ambiguous gateway, or a changing workspace leaves the transfer waiting for verification. The original boards, Worker profiles and credentials are reused. Existing prepared history remains visible subject to its workspace and native receipts. Regular Manager conversation reset still uses its existing route.

After an update on a managed Windows installation with a separate Worker dispatcher, Praxis refreshes the idle Manager gateway so it discovers the installed tools. It keeps the conversation, Worker dispatcher, credentials and review permissions. If **/tools** says refresh could not be verified, finish any active Manager turn, reopen Praxis and check **/tools** again. Keep the original request open and inspect it before taking further action. A startup check cannot approve or repeat a worker request.

When Setup has staged the verified app-owned Hermes runtime, the initial dispatcher review offers **Approve verified worker runtime and transfer dispatch**. The approval binds that installed candidate and the reviewed queue. Praxis confirms the Worker gateway runs from the candidate and owns the same native dispatcher before resuming the profiles. The existing Manager runtime and logical board identity keep their bindings. After restart, Praxis uses the recorded Worker runtime and checks its current dispatcher ownership before admitting reviewed worker controls.
