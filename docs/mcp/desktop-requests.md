# Ask the desktop owner to perform a local action

The local operator can call `desktop_request` from the Praxis Windows stdio adapter. Use this tool for Setup, recovery, desktop access and local choices. Signing in, changing configuration, opening a provider page and choosing a file require local review. A request never takes focus or sends a password, folder, model list, URL or file to the caller.

## Paired clients

Call `connect` and use the exact granted workspace. Read and Execute let you request a local access change, a folder choice, a linked issue, a presentation check or a read observation. Setup, report export, update checks and installation also require Admin. The desktop owner decides each request. No client can begin or finish it. A paired response wraps the receipt in `receipt`.

The desktop identifies a **Paired client** by its name and client ID prefix, followed by a separate request reference. Names can be repeated or misleading. Compare the ID with **Client and workspace IDs** in the connection review. If the prefix matches another client, Praxis shows the full ID. **Local operator** identifies requests from the operator adapter.

One new request consumes one unit from the grant. An identical submission, a status check and cancellation do not consume additional units. Use the same identity and UUID to inspect the outcome after reconnecting. A different identity or a changed grant cannot read that receipt. Pending requests lapse if the grant changes, expires or is revoked before local review.

On a desktop with manual operator access, open **Settings**, choose **Manage workspaces**, enter your operator credential and select **Open workspace preferences**. Pending requests appear on the next check while the window is visible. A locked session hides pending requests. If access changes while a request is visible, restore access and select **Refresh**. Use **Retry request check** for a connection failure.

After a decision, check the action and request reference above its result. If the result is unconfirmed, use **Refresh** to send the same receipt without running the action again. **Review next request** checks the live queue and shows the next pending request for a separate decision.

## Submit once

Choose the action from [Actions and outcomes](#actions-and-outcomes). Use the name as printed, such as `inspect_setup`. The desktop handles `review_desktop_request` itself. A client can check or withdraw its own pending request, and only the person at the desktop can carry it out.

For the operator adapter, call `state` to confirm the workspace. Use its exact ID, or `null` if no workspace is selected. For a paired client, use the workspace from `connect`. Generate one UUID for the action. Reuse that workspace, action and submission ID when you check the result after reconnecting.

```json
{
  "kind": "request",
  "workspaceId": "workspace_example",
  "submissionId": "edc23614-c8c1-4aba-bfa7-580542739d2e",
  "action": "inspect_setup"
}
```

1. The desktop displays the action, requester and short request ID. A pending request expires after 15 minutes. Select **Decline request** to refuse.
2. Select the named check for a direct observation. If the button opens Setup or System health, follow the instructions in the banner and perform that action locally. Opening the page leaves the request pending. You can still decline it.
3. Praxis normally waits for the host to confirm the exact request before it starts the action. If that reply is lost, the action does not start. [Locking a view locally](#review-access-on-this-computer) is the exception. The lock starts as soon as you choose the local lock control. An interrupted result stays unconfirmed. **Refresh** can resend an existing result without repeating the action.
4. Call the tool with `kind` set to `status` and the same workspace, submission ID and action. To withdraw a pending request, set `kind` to `cancel`. Once running, use the native controls. A running request without a terminal receipt becomes interrupted after 30 minutes. After expiry, the desktop can confirm only the interruption. Check the original result before making another request. If you leave Setup during sign-in, Praxis checks the same attempt when you return or the visible review queue refreshes.

If the host is offline, open **System health** in the installed app and choose **Retry local host** when available. Start the app first if it is closed. Reconnect and check the same request. If the initial request never reached the host, submitting the identical input and ID returns any existing receipt. A closed host cannot confirm an update, export or restart.

## Update and restart

Use `check_desktop_update` for a read-only check. The desktop owner chooses **Check for updates**. The receipt includes the installed version and SHA-256 of the current executable. A signed Windows x64 preview can also return the available version, source revision and installer SHA-256. A development build can report `unsupported`. A failed feed check reports `unavailable`.

Use a separate `update_desktop` request for installation. Choose **Review update**, compare the version, revision and installer SHA-256, save your work and choose **Install … and restart** or **Decline request**. The client cannot choose a feed, file or command. The desktop checks that the preview still matches, verifies the signature and signed version, and compares the installer bytes with the reviewed digest. Stop if verification fails.

After a restart, reconnect to the rediscovered host. Inspect the original request with `status`, then send a new `check_desktop_update` request with a fresh UUID. Even `installer_started` or a disconnected host leaves the installation unconfirmed. Compare the observed installed version with the reviewed target and the executable hash with the expected executable for that build. The installer and installed executable have different hashes. Never retry installation based on a missing response.

## Actions and outcomes

A completed exchange only confirms the supplied outcome. For example, `needs_setup` means the inspection succeeded and local work remains. Errors use `failed`, `cancelled` or `interrupted` without private details.

| Action | Local review | Outcome |
| --- | --- | --- |
| `host_diagnostics` | Check the last host failure | No recorded failure, startup problem or running host problem |
| `retry_host` | Retry a failed host | Ready only after reading fresh host status |
| `setup_environment` | Check environment | Operating system |
| `inspect_setup` | Check setup | Ready or needs setup |
| `check_desktop_update` | Check installed build and available preview | Current, available, unsupported or unavailable |
| `update_desktop` | Review build and explicitly confirm restart | Installer started, current, unsupported, unavailable or verification failed |
| `export_report` | In Reports, choose the range and **Export JSON** if allowed | Download requested. Confirm the save locally |
| `export_system_health` | Run health checks and choose the export file | Saved or cancelled |
| `hermes_recovery` | Select **Check recovery** for status only, or **Open System health** and choose **Install recovery upgrade** there | Available, unavailable or ready |
| `pick_hermes_worker_destination` | Choose a destination | Selected or cancelled |
| `apply_setup` | Confirm local settings in Setup | Applied or needs setup |
| `setup_model_catalog` | Choose a provider and select **Refresh models** in Setup | Live or cached |
| `test_setup_connection` | Test the connection locally | Connected, needs credential, needs sign-in or unavailable |
| `setup_codex_sign_in` | Complete sign-in in Setup | Signed in, needs sign-in or cancelled |
| `open_setup_provider_page` | Choose a supported provider link | Opened |
| `unlock_manager`, `lock_manager`, `unlock_overview`, `lock_overview` | Select the request, then use the corresponding Manager or Overview control | Unlocked or locked |
| `unlock_activity`, `lock_activity`, `kanban_unlock`, `kanban_lock`, `unlock_reports`, `lock_reports` | Use the corresponding control in Activity, Kanban or Reports | Unlocked or locked |
| `unlock_workspace_registry`, `unlock_provider_investigation`, `unlock_jira_investigation` | In Settings, expand Workspaces, GitHub investigation or Jira investigation and use the local access control | Unlocked |
| `kanban_open_issue` | Choose a card and open one of its existing linked issues in your browser | Opened |
| `pick_workspace_root` | Choose a folder locally. This request does not create or change a workspace. | Selected or cancelled |
| `exchange_desktop_presentation` | Check the current desktop's presentation connection without opening or acknowledging an offer | Checked |
| `observe_read` | Read the local preparation preference and record a new Activity attempt. Existing retries are preserved. | Recorded |

### Review access on this computer

Use the selected workspace for access requests. Before selection, only Setup, recovery and folder selection are available. Accepting a request to unlock a view can use existing device access automatically. When a credential is required, enter it only in Praxis. The requesting client cannot supply an unlock value or receive the session.

Requesting a lock or opening the request leaves access unchanged. If the view already has the requested access, choose **Check current access**. A confirmed match returns `already_open` or `already_locked`. If it does not match, use the local control or decline the request.

**At the desktop**, you can lock a view even when the host is offline. Choosing **Lock overview** starts the lock before Praxis asks the host to record it. Withdrawing the request or losing that reply cannot undo the local lock. Check the view itself to confirm whether it locked. A requested unlock still waits for the host to confirm the request.

**From the requesting client**, check `status` with the original workspace, submission ID and action. A `cancelled`, `running` or `interrupted` receipt alone cannot tell you whether the view is locked. Avoid repeating a lock just to obtain a receipt.

A presentation check does not grant presentation access. Use the existing scoped presentation tools for a specific offer. Only the desktop can open or dismiss it. After a restart, inspect the original receipt and confirm the current state before repeating an action.
