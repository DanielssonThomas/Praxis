# Native Kanban and issue links

Run `/kanban` in the desktop after managed setup to open the native Hermes board. The managed Manager has Hermes Kanban tools by default and uses the same board as the desktop. **Refresh board** rereads the current task statuses. A manual workspace uses its operator token to open the board.

## Configure the local view

- Set `PRAXIS_KANBAN_HERMES_HOME` to the selected Hermes home. Set `PRAXIS_KANBAN_HERMES_BIN` when its executable is outside PATH and `PRAXIS_KANBAN_BOARD` when selecting a board other than `default`.
- Use the operational database from `PRAXIS_MCP_CONFIG_FILE`, or set `PRAXIS_KANBAN_DATABASE` for a board-only local setup. When both are set, they must point to the same database.
- Set `PRAXIS_OPERATOR_TOKEN_DIGEST` to the SHA-256 hex digest of the operator token. The local browser and operator authorization are shared with [scoped approvals](approvals.md).
- Set `PRAXIS_GITHUB_TOKEN` to a credential with issue read access. The issue provider is unavailable without a credential. For a disposable loopback provider fixture, set `PRAXIS_GITHUB_API_ORIGIN`.

Enter an issue as `owner/repo#42` on its task card. Praxis confirms the exact issue through the GitHub API and records one local link event for the association. Existing links remain visible across native state changes. The Hermes profile and board identify the task's local projection. GitHub issue contents, PR activity and native status changes remain with their respective providers.

## Optional GitHub workflow investigation

From **Settings → Manage GitHub investigation**, choose a registered workspace and review the `github.com` resources and permitted reads before approving. An exact issue grants a read of just that issue. A repository sample grants one page of up to five recent entries and omits pull requests from observations. Repository issue types are a separate scope. The workflow profile reports up to twenty type entries. Praxis uses the local GitHub connection configured above. Approving or declining saves a workspace decision. GitHub requests begin when you run an approved read.

Select **On this device** to extract observations locally without sending source data to a model. Manager processing is unavailable because Hermes cannot enforce the approved provider and model before dispatch. Praxis shows canonical issue and repository sources, observed headings, checklist presence, labels, issue states and available issue types. These observations leave custom fields, workflow rules and unavailable metadata explicit. Revoking approval removes the current observations and stops further reads under that approval. Changing the configured GitHub credential or origin requires a new approval.

`node --test tests/provider-investigation.test.mjs` exercises the built host against an audited loopback fixture. The desktop browser suite covers the Settings flow with controlled IPC. Live GitHub validation requires an explicitly approved controlled project. [GitHub issue types API](https://docs.github.com/en/rest/repos/issue-types)

## Verification

After building, run `npm test` for projection, provider denial, input validation and durable replay cases. Set `PRAXIS_HERMES_BIN` and run `npm run test:kanban:live` for the browser, real Hermes CLI and an authenticated loopback GitHub API fixture. It verifies native ready → blocked → ready transitions, operator scope, the exact provider lookup and persisted issue identity.

The live fixture uses Hermes Agent v0.23.3 at `caafe5389ae585ef77387a962aee05b1bcf17029`, Python 3.14.10, Node.js 24.22.3 and Chromium 156.0.8078.79 on Linux x64.

## Desktop verification

In the packaged desktop, run `/kanban` or `/k`. The native bridge reads the local host's projection and uses the existing scoped provider verification to save a link. Select a verified issue to open it in the Linux desktop's default browser. The opener uses GIO and receives only the information it needs to hand off the HTTPS address.

Build and [package for Linux x64](desktop/README.md). Supply `PRAXIS_HERMES_BIN` and the absolute development package path in `PRAXIS_DESKTOP_DEB`, then run:

```sh
GDK_BACKEND=x11 xvfb-run -a dbus-run-session -- node --test tests/runtime/desktop/kanban.live.mjs
```

The native fixture uses an isolated Hermes board, an authenticated loopback GitHub provider, and a local browser handoff recorder. It checks ready → blocked → ready, missing setup and provider states, operator and provider refusal, one durable link after retry, and keyboard operation at a 390 × 700 viewport.

## Jira board mirror

On a managed desktop, **Settings → Manage Jira investigation → Sync Hermes Kanban with Jira** pauses or resumes a provisioned mirror. Enabling checks the boards immediately. While Praxis is open, it checks again one minute after each pass. Use **Reload Jira investigation** to refresh the sync status and **Refresh board** in Kanban to see newly mirrored cards.

The local host uses the authenticated Codex Atlassian MCP server through the Codex app server. Provision the managed setup directory with a local `jira-mirror.json` containing `enabled`, `site`, `cloudId`, `codex` (the local Codex executable), `hermesBoard`, `boards` (Jira project keys mapped to numeric board IDs), and `defaultProject`. The app uses the configured Jira boards and their backlogs. On Windows, a configured Codex Store path follows the current registered Store package after updates. Other Codex commands are used as configured. The separate investigation feature has its own read approvals.

Jira issues appear as `[KEY-123] Summary`. A project prefix such as `AXIOM: Summary` routes a new Hermes card. Unprefixed cards use the configured default project. The mirror carries titles, descriptions, and supported board transitions. Identities and last-agreed fields are stored in the local mirror database. Concurrent edits, ambiguous creations, rich-text conversion risks, and unsupported transitions are listed in `jira-mirror-status.json` in the same directory. Deletion, comments, attachments and assignee identities are outside the mirror.

A local `jira-prepared-status.json` can opt the managed desktop into status-only synchronization. Provide the same `site` and `cloudId` and list the approved `project`, immutable `issueId`, native `taskId`, `worktreeId`, `checkout`, `assignee` and `initialStatus` for each link. The connector reads the exact Jira issue before and after a transition. A verified completion keeps the current Jira status until the integration owner posts and links its GitHub pull request. The integration owner owns In Review and Done.

### Prepared Jira status pilot

To reconcile an approved prepared task with an existing Jira issue, provision `jira-prepared-status.json` in the managed setup directory. Set `enabled`, `site`, and `cloudId`, with the same site and cloud ID as `jira-mirror.json`. Each entry in `links` has `project`, the immutable Jira `issueId`, the Hermes `taskId`, the authorized `worktreeId`, absolute `checkout`, worker `assignee`, and the Jira `initialStatus` seen when approving the link. Verify the Jira issue and prepared task receipts before provisioning. Set `enabled` to `false` in this file to pause this mode.

This mode reconciles the configured links while Praxis is open. Queued and running work map to **In Progress**. Blocked work and cards returned to Triage or To Do after a failed run map to **On Hold**. Native review and completion map to **In Review**. The transition and its readback use the same immutable issue ID. A changed Jira status or an unconfirmed transition appears in `jira-mirror-status.json` for review. Jira Done stays under the review owner's authority. Titles, descriptions, and Hermes cards are outside this mode.

For a separately approved continuation, replace the link's active native identity and set `replacesTaskId` to the previously bound Hermes card. The predecessor must be complete with confirmed worker settlement and a matching Jira status. The ledger keeps the predecessor reserved, so an old configuration cannot restore it as the active association.

### Read-only Jira reconciliation preview

Run `node scripts/desktop/jira-mirror.mjs --preview <managed-state-directory>` with `PRAXIS_KANBAN_HERMES_HOME` set to the absolute native board home. Set `PRAXIS_KANBAN_BOARD` for a board other than `default`. The command uses the selected Jira cloud and site from `jira-mirror.json` and reads the native board and mirror receipts in read-only mode. It can run with synchronization paused. When the environment declares an operational database or MCP authority, it must resolve to the managed state directory’s `operations.sqlite`.

The preview reports Ready cards and explicitly linked cards, including archived competitors. It recognizes exact native import identities, confirmed Jira intake receipts, configured prepared links, and durable prepared status receipts. The preview retains a verified predecessor as history when the durable receipt and native reservation agree on its replacement. Jira display keys and Hermes titles are display data. Replay of a link leaves one candidate. Competing candidates require operator review. Only a verified Ready card with Jira **To Do** or **Ready** in the To Do status category can be eligible for normal approval.

Each invocation reads Jira by immutable issue ID. The preview scans at most 10,000 native cards and reads at most 100 exact Jira issues. The local `jira-reconciliation.sqlite` stores the latest observed revision and same-revision conflict signal, so an unavailable provider or an older response after restart cannot revive an earlier decision. The next invocation catches up by reading current Jira state. The command displays decisions without creating approval requests, transitions, or native work.
