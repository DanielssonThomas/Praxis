# Local operational state

Open `OperationalStore` from `@praxis/state` with a SQLite database file in a caller-owned directory. Node.js 24 provides SQLite. The store accepts task, session, event and usage records through the canonical schemas in `@praxis/contracts`. Close the store when the host shuts down and reopen the same file to read saved records by ID.

Create a task before recording its sessions and a session before recording its usage. Event subjects can refer to records held by other services or projected later. `eventsFor` returns saved events for a subject in insertion order. Runtime adapters and projections interpret event kinds such as `task.failed`.

Worker reports and pending action requests can include canonical event details. The MCP server stamps the authenticated principal into these details. Existing records without details remain valid.

Record writes return `inserted` for a new identity and `duplicate` when the canonical record already exists. Distinct content with the same ID raises `identity_conflict`. SQLite enforces unique IDs across connections, and every event and usage identity contributes at most one record. Use a stable ID when replaying the same observation. A measured zero remains a measurement, while unavailable usage preserves the source's reason.

`recordUsageObservation` stores reported usage and its `usage.observed` event in one transaction. Replaying the same usage preserves its first saved observation time. Existing compatible usage records or observations are reused. A conflicting identity rolls back any writes from that attempt.

A lookup for a valid ID with no record returns `undefined`. Invalid input, missing references, unsupported database versions and storage failures raise `OperationalStoreError` with distinct codes. All storage activity stays in the caller's local database. The package makes no telemetry or network calls.

## Workspace storage

Authenticated `GET /api/workspaces/storage` reads the selected workspace's current and latest complete observations. Send `POST /api/workspaces/storage` with that workspace's ID to advance one bounded pass. If a target needs several passes, the host resumes its saved directory position after restart. Concurrent calls can commit each position once. `inProgressBytes` shows bytes measured in the current target while its classification is pending. Send `"refresh": true` to begin a new observation after the previous run stops. The host checks the selected physical workspace and current authority before committing each observation.

The report counts logical file lengths inside `praxis/worktrees`, `praxis/artifacts` and `praxis/cache`. It protects registered worker work, failed check diagnostics, other evidence and shared caches. Earlier passed validation receipts and unverified workers remain in the unknown bucket. Redirected, changed or unreadable directories and directories beyond the traversal limits can leave a partial observation. `measurementIssues` totals the reasons for incomplete targets that reached measurement. The partial report retains the previous complete observation and puts measured bytes from incomplete targets in the unknown bucket. Verified reclamation requires the separate native owner, application lease and Git checks.

Store an optional `workspace-storage-policy.json` beside the operational database for this authority.

```json
{
  "schemaVersion": 1,
  "warningWorkspaceBytes": 50000000000,
  "minimumVolumeFreeBytes": 20000000000,
  "minimumSettledDays": 7
}
```

The two byte settings are optional report thresholds. The cleanup path applies the minimum settled age to the exact archived run using its verified native completion time. With a positive minimum and no verified time, the checkout stays retained. The default age is zero days. An invalid policy prevents cleanup until it can be read again. Use the existing scoped archive review to release archived work. [Manager access to storage reports](mcp/README.md#inspect-workspace-storage)
