# Use the local operator on Windows

Use this walkthrough with the [local operator connection](README.md). Each JSON block supplies arguments to the `operate` tool. All IDs, folder names, numbers and hashes are examples. Substitute the current values from your own read or receipt. Stop if the target or selection changes.

| Connection | What to use it for |
| --- | --- |
| Local operator | Read the selected workspace and call a named desktop API operation. Review the intended effect first. |
| [Paired assistant](paired.md) | Use the tools granted to that identity. A submitter with Read and Execute can request work. A separate reviewer with Read and Approve inspects and decides it. |
| Scoped worker | Use the [assigned tools](operations.md) and report against the assigned session. A reporting grant does not confer operator access. |
| [Desktop owner](desktop-requests.md) | Decide native requests on the device. Sign-in, unlock, file choices and update consent stay local. |

## Select a workspace or create one

Call `read` with `{"view":"workspaces"}`. Find the current ID in `selected.id` and the target in `workspaces.items`. If there are more entries, continue with the returned offset in `workspaces.next`. Match the target's name and ID.

**Switch to an existing workspace.** Put the current ID in the outer `workspaceId` and the destination in `input.id`. If nothing is selected, use `null` for the outer value. Here the operator is leaving `workspace_one` for `workspace_two`.

```json
{
  "operation": "workspaces/select",
  "workspaceId": "workspace_one",
  "input": {
    "id": "workspace_two"
  }
}
```

**Create a workspace.** This is an alternative to switching. Confirm the new absolute folder with its owner first. Creating a workspace prepares folders and selects it.

```json
{
  "operation": "workspaces/create",
  "workspaceId": "workspace_one",
  "input": {
    "name": "Sample",
    "root": "D:\\Example\\Sample",
    "kind": "work",
    "mode": "new"
  }
}
```

After either operation, read `workspaces` again, even if the response was lost. Confirm the selected ID, root and readiness. After creation, use the ID assigned by Praxis. The examples below call that ID `workspace_two`. If a creation may have partially completed, inspect the registry and folder before trying again.

## Register a checkout

Scan only the approved folders. Generate a fresh scan UUID. To stop the scan use `workspaces/discovery/cancel` with the same `id` and `scanId`.

```json
{
  "operation": "workspaces/discovery/scan",
  "workspaceId": "workspace_two",
  "input": {
    "id": "workspace_two",
    "scanId": "9b24196f-fb45-43bd-9099-cacb35b8816b",
    "roots": [
      "D:\\Example\\Projects"
    ]
  }
}
```

Inspect the returned `candidates.items`. For each repository you choose, copy its `key` into `candidate`. Check the path before registering. Keep the same scan ID.

```json
{
  "operation": "workspaces/discovery/register",
  "workspaceId": "workspace_two",
  "input": {
    "id": "workspace_two",
    "scanId": "9b24196f-fb45-43bd-9099-cacb35b8816b",
    "entries": [
      {
        "candidate": "7c58938f-b113-424d-a036-a6f5f1a69913",
        "alias": "Sample"
      }
    ]
  }
}
```

To verify registration or reconcile a lost reply, call `workspaces/discovery` with `input` set to `{"id":"workspace_two"}` and the same outer workspace. Match the repository and checkout by ID and path before starting any work. A relocation requires its own plan and review.

## Inspect repository facts

Use the repository and checkout IDs from discovery. Here the host requires the selected workspace inside the input as well.

```json
{
  "operation": "project-knowledge/refresh",
  "workspaceId": "workspace_two",
  "input": {
    "workspaceId": "workspace_two",
    "repositoryId": "repository_ba7893f7-ee78-443e-a80a-980a29136e40",
    "checkoutId": "checkout_14861c94-d091-43f9-90dc-e720346d3e8b"
  }
}
```

Check the commit and freshness in `inspection`. Review the evidence for the specific entry in `facts.items`. Confirm only a fact supported by that evidence. Copy the fact's `id` and the inspection's `fingerprint` together.

```json
{
  "operation": "project-knowledge/confirm",
  "workspaceId": "workspace_two",
  "input": {
    "workspaceId": "workspace_two",
    "repositoryId": "repository_ba7893f7-ee78-443e-a80a-980a29136e40",
    "checkoutId": "checkout_14861c94-d091-43f9-90dc-e720346d3e8b",
    "factId": "fact_1111111111111111111111111111111111111111111111111111111111111111",
    "fingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}
```

After a lost reply, use `project-knowledge/read` with the workspace and repository IDs. Look for `confirmed` on the same fact. Refresh and review again if the source changed.

## Save a held ticket and recover it

For manual intake, use a fresh UUID and save the exact request locally before sending it. A UUID works with earlier releases that required it for recovery. For a provider import, first use the approved issue preview and review its requirements, consent and revision. Keep credentials out of prompts and ticket text.

```json
{
  "operation": "kanban/intake",
  "workspaceId": "workspace_two",
  "input": {
    "workspaceId": "workspace_two",
    "requestId": "58e9ec54-76d3-4f34-b837-bfe2a5d16611",
    "title": "Review release notes",
    "requirements": "Check the Windows setup instructions."
  }
}
```

A `saved` receipt contains `openTicket`. Read `kanban` to confirm one held card by its native ID. A pending receipt or a lost response needs reconciliation. Keep the same workspace and board. Never submit another ticket to check the first.

For a manual ticket, compute the lowercase SHA-256 digest of the UTF-8 bytes of `JSON.stringify([workspaceId, requestId, title.trim(), requirements])`. Preserve the exact requirements, including whitespace. The digest below corresponds to the example above. Recalculate it after substituting your original values.

```json
{
  "operation": "kanban/intake-recovery",
  "workspaceId": "workspace_two",
  "input": {
    "action": "recover",
    "workspaceId": "workspace_two",
    "requestId": "58e9ec54-76d3-4f34-b837-bfe2a5d16611",
    "digest": "586a609c1cb889574432f5d43298ca7d19638a809b6143a05b3ac22ce38f9d14"
  }
}
```

For the guided first ticket, check the board's `firstTicket` identity first. Use `kanban/intake-recovery` with `{"action":"resume_first_ticket","workspaceId":"workspace_two"}` as input only for that receipt. If the result stays pending, retain the receipt and investigate the original card. Saving a card leaves dispatch for a separate decision.

## Record an estimate

Read `kanban` again. Use the card's `nativeId` as `cardId`. Copy the workspace, board and revision from its current `forecastEdit`. If that object is absent, leave the estimate unchanged. Use a fresh request UUID for the new forecast.

```json
{
  "operation": "kanban/forecast",
  "workspaceId": "workspace_two",
  "input": {
    "workspaceId": "workspace_two",
    "board": "default",
    "cardId": "t_aabbccdd",
    "requestId": "78fd257c-c9f6-4b6c-8762-e48b3b0fdf10",
    "expectedRevision": 1,
    "basis": "Disposable operator test",
    "ranges": {
      "activeMinutes": { "low": 2, "high": 4 },
      "elapsedMinutes": { "low": 5, "high": 10 },
      "inputTokens": { "low": 100, "high": 200 },
      "outputTokens": { "low": 10, "high": 50 }
    }
  }
}
```

Check the returned revision and read the card back. If a response was lost, reconcile the revision first. An identical request can recover its receipt. A conflict requires reading the latest estimate and reviewing the change again. A new request ID represents a separate edit.

## Change appearance

For a theme change use the small patch below. Read `settings` afterwards and check `display.theme`. Saving the full settings document requires a fresh read and review of all affected fields.

```json
{
  "operation": "settings/theme",
  "workspaceId": "workspace_two",
  "input": {
    "theme": "light"
  }
}
```

For Reports, check the retention period, collection and export choices before changing preferences. Clearing recorded history requires a separate explicit confirmation. After an interrupted clear, read Reports before taking any further action.

## Windows verification record

The [operation inventory](operations.md) and [native command map](coverage.md) describe the roles, owner and recovery path for individual actions. This record distinguishes the checks run on Windows from decisions that still require a human.

| Feature | What was verified | Limits and next step |
| --- | --- | --- |
| Discovery and routing | On [2c43cd74](https://github.com/DanielssonThomas/Praxis/commit/2c43cd7498430a21e046c97e7b1e274d6ac3a147), the inventory covered 81 native commands and 64 host paths. The MCP SDK exercised 18 read views, 46 operations and 32 desktop handoffs using synthetic responses. | Routing proves that the client sent the right request. Check the owning service's receipt for the outcome. |
| Windows Setup, locks and maintenance | On that revision a disposable Windows host accepted all 32 request types from the operator and from an administrator with Read and Execute. A submitter without Admin could request 17. A reviewer alone could request none. | These checks cancelled or declined requests. Native actions require a local decision. No installer, sign-in or export was authorized by those checks. |
| Workspace, repository and settings | The isolated operator trial on that revision created and switched workspaces, registered a local checkout, confirmed a fact, declined relocation and read back appearance and report settings. | Check the selected root, scan and revision again after a restart. No live workspace was moved. |
| Kanban and forecasting | The same trial saved one held card on a disposable Hermes board, recovered the UUID request and replayed the same forecast with no second revision. | Use the exact receipt. A provider import also needs valid current authorization. |
| Codex and independent approvals | The [Codex trial](https://thomasdanielsson03.atlassian.net/browse/PAX-127) followed a real development task, read its question, obtained independent review of a reply and confirmed acknowledgement. The client saw a failing regression separately from passed application verification. | Check worker test results even when application verification passed. A reviewer needs a different identity. |
| Second client and recovery | The [planning client trial](https://thomasdanielsson03.atlassian.net/browse/PAX-132) used a separate local SDK program. It followed its own test change after reconnect, handled an independently reviewed answer and confirmed a reviewed stop on another assignment. | One operator coordinated the two identities. An external assistant service and a second human operator were outside the trial. |
| Revocation and restart | The isolated Windows host restored all 64 terminal handoff receipts after restart, refused access after revocation and left no pending handoffs. The [event trial](https://thomasdanielsson03.atlassian.net/browse/PAX-133) followed the original cursor across a live update. | Preserve the last acknowledged cursor. Check gaps, durability and cumulative losses even after a successful call. |
| Reports, provider access and updates | The Windows checks included reading Reports and provider views, [reviewing local updates and withdrawing an export](https://thomasdanielsson03.atlassian.net/browse/PAX-147). | Reading a provider does not authorize import. Local consent, credentials, signing and installation are separate. Check the exact installed version after restart. |

The two development trials used installed Praxis 0.1.0, Node 24.22.3 and Windows 10.0.26300, integration revision `fc962d6326a973ab89835421bba25f30612aee18`. Their Jira records include the tested task revisions and worker outcomes. Newer builds can change the available tools. After updating, reconnect and check discovery, workspace selection and the original receipts.

Run `node --test tests/mcp/operation-coverage.test.mjs tests/mcp/windows-operator-guide.test.mjs` after the [workspace build](../../README.md#development) to check the inventory and example contracts. These checks do not submit real work.
