# Ask the desktop owner to perform a local action

The local operator can call `desktop_request` from the Praxis Windows stdio adapter. Use this tool for Setup and recovery. Signing in, changing configuration, opening a provider page and choosing a file require local review. A request never takes focus or sends a password, folder, model list, URL or file to the caller.

## Submit once

Run `state` to confirm the workspace. Use its exact ID, or `null` if no workspace is selected. Generate one UUID for the action. Keep the three identifiers unchanged for the entire request.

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
3. The native action begins after an exact claim. A lost claim response stops execution. An interrupted result stays unconfirmed. **Refresh** can resend an existing result without repeating an action.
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
