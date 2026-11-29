# Foreground manager

The local Praxis host streams a dedicated conversation with the selected [named Hermes manager](hermes-manager.md). Configure the manager's named `PRAXIS_HERMES_ORIGIN`, its local `PRAXIS_HERMES_API_KEY`, and the existing [operator token and MCP authority](approvals.md). The configured Hermes profile must match `manager.profile` in portable settings. Restart the shell after changing the configuration.

## Use the Manager view

Open **Manager**, enter the local operator token, and type a message in the permanent command bar. Slash commands still navigate the shell while a reply streams. If a connection drops or you lock the Manager, open it again and choose **Reconnect** to resume the current turn. The open tab retains its conversation across view changes and stream reconnects. The operator token stays in memory and is cleared on lock or reload.

In the desktop Manager, use `/reset` to start a fresh conversation on the configured named profile. Unlock Manager first. If a turn is still active or unresolved, settle it before retrying. A successful reset clears the displayed conversation, turn usage, and related cards. Hermes retains the previous transcript. New turns continue in the fresh session after reopening Praxis or restarting its local host.

Hermes reports tokens for an individual turn when available. The Manager shows those separately and marks the context window and compaction as unavailable.

## Submit and receive output

Use an authenticated `HEAD /api/manager/turn` to check operator access. The valid setup responds with 204 and performs no native operation. Send `POST /api/manager/turn` with the local shell's exact origin, the operator bearer in `Authorization`, and `Content-Type: application/json`. A caller provides a stable turn ID and the prompt.

```json
{
  "turnId": "manager-turn-1",
  "prompt": "Inspect the current assignment and tell me what is missing."
}
```

A successful response is newline-delimited JSON. A `snapshot` record includes `runId`, the accumulated bounded `snapshot` and the runtime's `usage` report. Replace the displayed output with each snapshot. The stream ends at a terminal native status, or with an `error` record if native output becomes unavailable. A malformed or unauthorized request fails before the native turn starts.

Use a new turn ID for a new message. Resubmit the same ID with the original prompt to recover a turn after a disconnect within [Hermes's retention window](hermes-runtime.md). Closing the stream leaves the native turn running. The browser supplies neither a native session identity nor Hermes credentials. The dedicated Manager uses the task identity `task_foreground_manager` and starts in `session_foreground_manager`. The desktop submits reset through the authenticated `POST /api/manager/reset` route. The local host stores the active session and turn receipts per named profile in a Manager database beside portable settings. A turn ID from a prior conversation cannot be replayed into the new one.

## Live state and actions

The manager reads live state through its installed MCP principal. Use the [MCP authority file](mcp.md) to grant specific tasks, sessions, and action kinds. Out-of-scope reads and requests are refused by MCP. The manager can report missing information explicitly. Background queue integration is tracked in [#18](https://github.com/DanielssonThomas/Praxis/issues/18).

A granted cancel intent records `session.stop` in Activity. The operator must approve the exact action before the existing approval service requests a stop. A granted `task.delegate` or `task.reprioritize` intent records its target in Activity. Those intents have no configured executor in this integration and Activity shows a refusal when reviewed.

## Verify

The [native manager fixture](hermes-manager.md#verify-the-setup) exercises the installed manager, its private stream in Chromium, a read through real Hermes MCP, and a separate running Hermes worker. It observes foreground output before worker completion, navigation and stable-ID reconnect, scoped action recording, and the exact approved worker stop. Its provider is scripted on localhost.

## Related tasks and workers

Manager can attach cards to a completed reply. In the shell environment, set `PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID` to the manager's exact principal in the same `PRAXIS_MCP_CONFIG_FILE` used by the [local authority](mcp.md). Cards use that principal's task and session grants, with the same scoped reads as the MCP tools.

The [manager profile template](../scripts/hermes-manager-soul.md) describes the optional footer for manager replies. The shell accepts up to four distinct task or session references at the end of a reply and reads details from Praxis and the bound Hermes run. Missing and unauthorized references both produce a generic unavailable card. Cards show the status observed when the reply finishes. Expand or dismiss a card in the conversation. In **Settings → Display**, clear **Show relevant cards automatically** to turn off cards on subsequent replies.
