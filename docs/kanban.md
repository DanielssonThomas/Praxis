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

Build and [package for Linux x64](desktop.md). Supply `PRAXIS_HERMES_BIN` and the absolute development package path in `PRAXIS_DESKTOP_DEB`, then run:

```sh
GDK_BACKEND=x11 xvfb-run -a dbus-run-session -- node --test tests/runtime/desktop-kanban.live.mjs
```

The native fixture uses an isolated Hermes board, an authenticated loopback GitHub provider, and a local browser handoff recorder. It checks ready → blocked → ready, missing setup and provider states, operator and provider refusal, one durable link after retry, and keyboard operation at a 390 × 700 viewport.
