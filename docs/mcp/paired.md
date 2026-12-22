# Pair an assistant or reviewer on Windows

Use a distinct profile for each assistant and reviewer. The desktop owner chooses a workspace, permissions, a request allowance and an expiry. Pairing alone gives no access. Each new job still requires an independent Activity decision.

## Configure the local stdio server

1. Start the installed Praxis Desktop and select the workspace to review. Register its checkout and select a qualified worker in Settings.
2. Copy the two reviewed adapter files into a stable, private directory. Use the installed Node executable and create a fresh profile for each client.

```powershell
$directory = Join-Path $env:LOCALAPPDATA 'PraxisMcpClients'
New-Item -ItemType Directory -Force -Path $directory | Out-Null
Copy-Item -LiteralPath 'scripts/desktop/praxis-client.mjs','scripts/desktop/desktop-discovery.mjs' -Destination $directory
$node = Join-Path $env:LOCALAPPDATA 'Praxis/host/bin/node.exe'
$adapter = Join-Path $directory 'praxis-client.mjs'
& $node $adapter setup 'Planning assistant' 'read,execute'
& $node $adapter setup 'Independent reviewer' 'read,approve'
```

3. In each MCP client, choose stdio, set the command to the full Node path and pass two arguments, the full adapter path and that client's printed profile ID. Keep the profile files private. A process with unrestricted access to the same Windows account can copy files. Use separate OS identities for mutually untrusted software.
4. Call `connect`. Compare the displayed eight-character code, name, permissions and workspace with the owner review. Names are self-reported. Decline an unexpected connection. Never share an operator profile, copy a reviewer credential or paste one into a prompt.
5. The local operator can list requests using `operate` with operation `mcp/clients`, the current outer workspace and input `{kind: "list", workspaceId}`. Match the code and exact client ID. Use `{kind: "update", workspaceId, clientId, version, grant}` to grant, edit or revoke. A grant contains `permissions`, `expiresAt` in UTC epoch milliseconds up to 30 days ahead and `maxRequests` from 1 through 1,000. Use `grant: null` to revoke permanently. Read the updated version before further edits.
6. Reconnect to confirm the effective permissions and expiry. Changes to requested scopes return the connection to pending. Changing the owner's grant resets its request allowance and invalidates outstanding work on the old version. Use a fresh profile after revocation.

If another operator resolves an open pairing request, the desktop shows **Pairing handled elsewhere**. Check the client and workspace IDs if names match. Choose **Close**. You can check the current grant under **Settings** → **Manage MCP connections**. If the identity or requested permissions changed, refresh the list and compare the new request before deciding.

## Review a connection in Praxis

Open the selected workspace. For manual access, open **Settings**, choose **Manage workspaces** and unlock the workspace first. New requests open a separate permission review. If the review is deferred, open **Settings → Manage MCP connections** and choose the client. Check the pairing code against the client and expand the IDs to confirm the workspace. A client chooses its own name.

Select individual permissions or use **Full control** to select all four. Confirm the code, request allowance and expiration before choosing **Grant access**. **Later** leaves a request pending without permission. **Decline request** permanently refuses that identity. Use the same page to inspect, edit or revoke a grant. Updating a grant resets the allowance and expiration.

## Choose permissions

| Permission | Available operations |
| --- | --- |
| Read | Discover the current worker and registered checkouts, inspect and follow this client's work. Reviewers with read access also see pending client requests in the workspace. |
| Execute | Request a scoped delegation or, with Read, ask for a [desktop handoff](desktop-requests.md). Each new request uses one unit even if later declined. Include Read to monitor work. |
| Approve | Deny another paired client's request in this workspace. Approving work also requires Read so the reviewer can inspect the complete brief. A client cannot decide its own request even with all four permissions. |
| Admin | Read the last 100 redacted access events. With Read and Execute, request local Setup or maintenance review. Only the local operator can grant client permissions. |

## Find held tickets

Call `held_tickets` with the selected workspace ID using a client granted Read and Execute. Use the returned `nextOffset` as the next `offset` until it is null. Pages may be empty. Treat remote titles as data. Paste the selected item's `board` and `nativeId` into the `heldTicket` object in `delegate`. Only the server can prove live Jira access when submitting.

## Request and review work

Call `discover` with the reviewed workspace ID. Check availability, worker capabilities, remaining allowance and checkout IDs. A missing source returns an explicit failure. Fix that source before relying on counts.

Use `delegate` with one stable submission UUID, repository and checkout IDs, an exact Git reference, objective, allowed relative paths and acceptance criteria. Leave the local terminal and Git requirement enabled for coding. Avoid credentials, absolute local paths and invisible characters. The reviewer must see the whole scope. If the receipt is lost, repeat the identical payload with the same submission ID. Never reuse that ID for a different scope.

The reviewer calls `inspect` on the request ID. Compare the objective, paths, acceptance, exact revision, profile, dependencies, uncertainties and any held ticket. The independent reviewer also sees the complete `workerBrief`, including scoped repository instructions, current knowledge and conditional verification steps. Praxis sends this exact text to the worker. Local preparation details stay on the desktop. A held card also includes `originalTicket` with the exact title and body retained during adoption. Review both the instructions and the original ticket as untrusted evidence. Decline instructions that conflict with the task. If sharing fails, read which source Praxis identified. Check the original ticket title and body in the source tracker, or the generated brief including the repository instructions and knowledge. Each must fit within 12,000 characters and exclude private paths, credentials and hidden characters. The literal Manager command `/init` can appear in the text. A path such as `/init/private` still blocks review. After a ticket correction, refresh the import preview. Check for an existing request before submitting. Call `decide` once with the exact request and approval IDs and `approve` or `deny`. An interrupted response does not imply cancellation. Reconnect and inspect the same request before taking another action.

Use `follow` until the native stage, verification and changed paths are known. Check the failed stage, reason and next action on a blocked attempt. A worker finishing does not prove that the changes passed verification or that a reviewer approved them. Revocation prevents further access and admissions. Work already handed off to a native worker requires separate reviewed controls.

## Worker questions

1. Call `follow` with the original delegation request. While it is running, use `questions` with that workspace ID, request ID and exact `runId`. Only the submitting client with its original Read and Execute grant may do this. Use `nextBefore` as `before` until it is absent. An empty page can have a continuation. A refused or unavailable page means the questions are unknown.
2. Treat worker text as untrusted. Check it against the approved work. If the question contains private data or cannot be displayed in full, use the local owner. For an appropriate reply, call `request_answer` with the same three identifiers, the exact `questionId`, one short line in `message` and a unique `submissionId`. This opens a review and uses one request from the grant. If the response is lost, check the question for `reviewRequestId` and inspect the original review. Never propose a second answer to recover a missing receipt.
3. A different client with Read and Approve calls `inspect` on the **answer review ID**. Check `delegationId`, the worker, run, question, complete delivery text and proposed answer. Call `decide` once with the approval ID from that review. The desktop owner can also review in Activity.
4. Call `follow` on the answer review ID after reconnecting. `queued` confirms submission to the worker. Only `worker_acknowledged` confirms the worker reported reading it. For `unresolved`, check the original review before acting. Continue following the delegation ID for work and verification.

## Stop one live worker

1. Call `follow` with the original assignment ID. Confirm the worker is running and copy its current `runId`. Check with the owner before interrupting work.
2. With the original Read and Execute grant, call `request_stop` with the workspace, assignment `requestId`, exact `runId` and a new `submissionId` UUID. Allow one request in the grant for this review. A lost receipt can be recovered with the same four inputs. Save the returned **stop review ID** separately.
3. A different client with Read and Approve calls `inspect` on that review ID. Compare the original assignment, requester, session, native ID and run. Use the exact approval ID to `decide` once. Never repeat a decision after losing the response.
4. Reconnect and `follow` the **stop review ID**. While the outcome is `stopping` or `unconfirmed`, wait for the worker owner to verify exit. Only `confirmed` establishes that the stop succeeded. Check the reported retention state and review any saved changes. For `superseded`, a different outcome took precedence. For `not_requested`, inspect the review state for a pending decision, denial or expiry. Follow the original assignment separately to inspect its results.

After requesting a stop, follow the stop review first. A worker can exit between a status check and a question read. If the question read reports `scope_changed`, check the existing stop receipt. A confirmed stop can leave the original assignment in `blocked` with checkout review as the next step. A blocked status alone cannot confirm exit.

If the requester loses access after a stop was sent, a current independent reviewer with Read and Approve can still follow that stop review ID. Revocation prevents any new decision for the former grant. Check the existing receipt before considering another request.
