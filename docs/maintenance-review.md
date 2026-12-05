# Praxis maintenance review

Reviewed source: `98ad95e8b7540fe216a3b93ac3ef99d08b668810`. Governing Axiom revision: `96014e73ca14111be83c448898e41559f0f87f88`. This review covers the repository's source layout and selected integration paths. Runtime acceptance belongs to the individual delivery issues.

## Coverage

A scan of the tracked tree counted TypeScript, JavaScript, Rust, Python and shell source, including tests and excluding generated IPC bindings. Counts are files. Grouped rows show each area's count in order.

| Areas | Files | Ownership reviewed |
| --- | --- | --- |
| Desktop | 193 | Angular features and shared components, Tauri IPC and native host, feature browser checks |
| Contracts, state, settings | 7, 18, 3 | Versioned record shape, durable operational records, portable policy and preferences |
| Hermes runtime, Kanban, Codex runtime | 7, 4, 4 | Native observation and commands, board projection, direct worker lifecycle |
| Approvals, management, MCP | 2, 4, 9 | Authorization and execution, effective policy, scoped agent requests |
| Shell | 62 | Host composition, projections, prepared worktree ownership and cleanup |
| Scripts, tests | 41, 92 | Setup, release and native verification, package and integration regression coverage |

To reproduce the inventory, run `git ls-tree -r --name-only 98ad95e`. Include extensions .ts, .tsx, .js, .mjs, .rs, .py, .sh and .ps1, excluding paths containing /generated/. Review generated bindings at their generator boundary.

## Findings and follow-up

* **Shared authority (AX-02, AX-03, AX-08).** Kanban's Windows process identity and worktree observer modules re-export the Hermes runtime implementations. Preserve this dependency direction. Overview already composes the prepared-worktree observer, while the Manager's MCP inspection checks static grants. The two surfaces can present different sets of workers. An authorized workspace projection needs to preserve the separate worker reporting grant and revalidate the selected workspace on asynchronous reads.
* **Lifecycle responsibilities (AX-02, AX-06, AX-07).** In `packages/shell/src/hermes-worktrees.ts`, reconciliation recovers interrupted preparation, handles reporting authority, observes the board, qualifies triage, persists native results and decides physical retention in one method. Extract the settled-retention decision with its existing owner, application and Git checks after the cleanup repair lands. Exercise live, uncertain, unpublished and confirmed terminal cases before and after the extraction. The existing CAS transition must remain at the mutation boundary.
* **Configuration (AX-07).** The setup guide repeats a literal one-second delay in scan recovery and sign-in polling. Give each cadence a name at its owning component when the active onboarding work settles. Keep an interaction timing invariant local. User-facing storage retention and resource thresholds belong in portable settings.
* **Angular composition (AX-01, AX-07).** All 49 tracked .component.ts files have a same-stem template or stylesheet in the same directory. The daily plan template, HTML, CSS and browser check share a feature directory. Keep this layout when moving daily planning beside chat. Axiom's pinned angular-nx profile already describes page co-location. A separate CSS-to-SCSS conversion would add no acceptance evidence.
* **Evidence (AX-04, AX-05).** Package and desktop tests address different boundaries. Prior triage qualification and first-run application verification have distinct targets. Repeat workspace replacement, negative authorization, restart and measured reclamation in their actual Windows paths before declaring stability. Preserve the exact build, observations and remaining hands-on gaps.

The pinned core defines maintainability and ownership. It does not prescribe a global constants file or a universal threshold for extracting numeric literals. A focused future profile clarification could distinguish local invariants from user-configurable policy, with an example of each. The development installation's Codex plugin inventory showed no installed Axiom engineering plugin. The review used the pinned repository directly; installed-plugin execution was unavailable.
