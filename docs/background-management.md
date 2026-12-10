# Background management

Praxis schedules background management in an independent local process while Hermes runs the manager turns. Use a separate named Hermes profile configured with a dedicated read-only Praxis MCP principal. Give that principal only the task and session IDs it needs. Set `actionKinds` to an empty array and `canReport` to false on its session grants. Set `canWrite` to false on any memory project grants. Start MCP with that grant already in place, and give the native background profile only its matching MCP credential. The worker returns advisory text. The operator continues to use the ordinary activity and approval paths for scoped actions. [Hermes profile setup](hermes/manager.md) · [MCP authority](mcp/README.md)

## Run the queue

Build Praxis. Use the same local `PRAXIS_MCP_CONFIG_FILE` as MCP and the shell. Set `PRAXIS_BACKGROUND_HERMES_ORIGIN` to the named local gateway URL, such as `http://127.0.0.1:8642/p/praxis-background`. Set `PRAXIS_BACKGROUND_HERMES_API_KEY` to its native API bearer and `PRAXIS_BACKGROUND_PRINCIPAL_ID` to its read-only MCP principal. Supply credentials through local host configuration.

Run `npm run management`. `PRAXIS_BACKGROUND_CONCURRENCY` defaults to 2 and supports 1–10. `PRAXIS_BACKGROUND_MAX_ATTEMPTS` defaults to 3 and supports 1–5. Use one consistent configuration for workers sharing the database. The queue binds to its configured native profile and principal so a restart on another profile cannot redispatch a stale native turn. The foreground and background services use independent native conversations.

Authorized `report_worker` question, result and blocker events enter the queue automatically. Ordinary progress reports stay in their existing journal. To enqueue host-authorized direction or maintenance, save a local JSON file and run `npm run management -- enqueue /absolute/path/to/work.json`. Use a stable event ID for an exact retry.

```json
{
  "id": "event_background_example",
  "taskId": "task_registered_example",
  "kind": "direction",
  "instruction": "Review the worker handoff before continuing routine maintenance."
}
```

Direction comes ahead of waiting worker reports and maintenance. Active native turns retain their slots. `npm run management -- list` reads local work states and advisory results. These records can contain task text. `npm run management -- usage` reads distinct native management receipts. General Reports retains its existing worker usage projection.

## Recovery and review

SQLite preserves input identity, attempt number, native run ID and claim ownership. A worker reclaims an expired 60-second lease and polls its saved run. With an unacknowledged submission it reuses the same turn identifier and input within the verified Hermes idempotency window. A confirmed terminal failure can use a new attempt after a delay.

An exhausted attempt creates **Needs human review** in Activity. Repeated native failures with an unknown execution outcome also produce a review card. That item holds its concurrency slot until the native outcome is investigated, so recovery cannot start an additional speculative turn. The coordinator stops automated submission replay before the native key can expire. Review cards carry the original work and task identity and grant no execution authority.

## Read a foreground Manager briefing

The local operator can read `GET /api/manager/briefing` for the configured named Manager. To enable it, place a `manager-briefing.json` beside the local Praxis settings with the selected workspace ID and an IANA time zone.

```json
{
  "version": 1,
  "workspaceId": "workspace_12345678-2222-4333-8444-555555555555",
  "zone": "Europe/Mariehamn",
  "afterDayChange": true,
  "inactivityMinutes": 120
}
```

`afterDayChange` is enabled by default. `inactivityMinutes` is optional and accepts 1–10,080 minutes. A briefing becomes due when the selected local day changes or the configured inactivity interval passes after the last acknowledged foreground turn. Praxis records that time against the named Manager and the physical workspace. A retry of a known turn keeps the previous timestamp. Older turns recorded without briefing configuration do not seed its activity clock.

The briefing shows the selected workspace and up to one eligible held-ticket preview from the current Daily plan window. It exposes the existing preview identity and expiry. It leaves ticket review and dispatch on their existing approval paths. [Daily plan authority](overview.md#daily-plan-dispatch)

## Verification

Run `npm test` for claim, retry and failure cases. After building, set `PRAXIS_HERMES_BIN` to pinned Hermes Agent v0.23.3 and run `npm run test:management:live`. The isolated loopback fixture verifies actual MCP worker reports, denied native background action requests, independent foreground progress, restart and separate metering.

## Request Activity review for an exact briefing proposal

Open Manager when a briefing is due to see the workspace handover and proposed ticket. Choose **Yes, request review** on that ticket, then **Open request in Activity** to review the exact request.

Pass the displayed `proposalId`, `previewId` and `generation` to the authenticated local `POST /api/manager/briefing/confirm` route with `decision` set to `"yes"`. Praxis returns the request ID for the existing Activity review. Activity owns the separate decision that can authorize execution.

Resend the same confirmation to recover an already recorded receipt in the same foreground scope, including after a host restart. A changed Manager grant, workspace, Daily plan or expired proposal requires a fresh briefing before creating a review. Ordinary Manager chat continues to use its conversation route.
