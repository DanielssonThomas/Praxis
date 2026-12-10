# Praxis v1 architecture

## Runtime and desktop target

Praxis ships an Angular application in a Tauri desktop window. The [desktop development guide](desktop/README.md) covers native builds on Windows, Linux and macOS, Angular composition and validation. Tauri owns desktop startup, local host supervision, operating system detection and the native IPC boundary. The published v1.0.0 release is verified on Linux x64. [Release evidence](https://github.com/DanielssonThomas/Praxis/issues/24)

The existing Node.js 24 host listens on loopback and owns credentials, execution authority and operational storage. Angular renders local state and uses the desktop bridge to request host operations. Hermes runs separately and owns orchestration, dispatch and native session lifecycles. The [Hermes runtime adapter](hermes/runtime.md) maps native run identifiers and capabilities into Praxis session snapshots. Closing Praxis leaves independently running Hermes work active.

## Source layout

Repository-level Desktop setup and integration scripts live in `scripts/desktop`, and Hermes profile installers, assets, and helpers live in `scripts/hermes`. `scripts/worker` contains the worker application and browser helpers. The prepared-checkout runner and its native qualification files keep their documented paths because the host checks for them in existing worktrees. `scripts/vendor` owns the pinned upstream and qualification sources. Native packaging keeps the Desktop and Hermes directories together under `host/setup`, with launchers at the existing installed profile commands.

The Node host in `packages/shell/src` groups Manager, Jira, daily planning, Codex delegation, worker, and workspace code by domain. Browser asset modules keep their stable `/assets` paths. TypeScript packages define named contracts under the owning `models` directory and re-export their public contracts from package entry points. Schema-derived types stay with their schemas.

Tests with an established domain live in `tests/<domain>`. Opt-in native tests and their platform fixtures live in `tests/runtime/<domain>`, and shared fixtures remain in `tests/fixtures`. Development, release, and integration guides live under their own domains. [Desktop](desktop/README.md) · [Hermes Manager](hermes/manager.md) · [Hermes Worker](hermes/worker.md) · [Hermes runtime](hermes/runtime.md) · [Jira](jira/investigation.md) · [MCP](mcp/README.md)

## Shared contracts

`@praxis/contracts` is the canonical owner of Praxis task, session, event, action, approval and usage record identities. All records carry an explicit schema version. Record kinds use distinct ID prefixes with opaque, case-sensitive suffixes. References use the same parsers as the records they identify. Adapter IDs stay external and are mapped to stable Praxis IDs by the owning integration. Runtime schemas validate record shape and typed references. Storage and service owners verify that referenced records exist and that actions are authorized.

The contracts cover Praxis operational records. Axiom owns task briefs, effective-policy identity, capability and host identity, evidence, and benchmark results. Those contracts apply at the Axiom integration boundary in [#23](https://github.com/DanielssonThomas/Praxis/issues/23). The pinned Axiom contracts package is a private, unpublished workspace package. Use its documented interfaces at that boundary and reuse the package through an authorized distribution when available. See [the upstream contract inventory](https://github.com/DanielssonThomas/Axiom/blob/96014e73ca14111be83c448898e41559f0f87f88/docs/architecture.md#workspace-contracts).

| Area | Owner |
| --- | --- |
| Record identity, versioning and runtime snapshots | Shared contracts package |
| Native execution and identifiers | [Hermes runtime](hermes/runtime.md) and [direct Codex worker](codex-worker.md) adapters |
| Native task projection and provider issue links | [Kanban](kanban.md) |
| Local persistence, references and event replay | [Local state store](operational-state.md) |
| Agent coordination and scoped request intake | [Praxis MCP](mcp/README.md) |
| Approval semantics and execution authorization | [Approval and execution services](approvals.md) |
| Delegation admission and integrated completion | [Effective task policy](effective-policy.md) |
| Measured usage and reporting policy | Native adapters and reporting service |

See the [Hermes feasibility review](hermes/feasibility.md) for the native surfaces under consideration and their verification requirements.

See the [revision-bound maintenance review](maintenance-review.md) for the workspace source inventory and stabilization findings.
