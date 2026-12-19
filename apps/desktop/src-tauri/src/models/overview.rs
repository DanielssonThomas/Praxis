use crate::models::manager_delegation::{CollaborationAttemptPhase, ManagerDelegationResultStatus};
use crate::models::presentation::{SessionSnapshot, SessionSummary, TaskSummary, UsageMeasurement};
use crate::models::session_control::SessionControl;
use crate::models::settings::ProjectPreparationMode;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct DailyPlanView {
    workspace: String,
    day: String,
    zone: String,
    budget: String,
    tickets: Vec<DailyTicketView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    journal: Option<Vec<DailyPlanRevision>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeline: Option<Vec<DailyNativeRun>>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DailyPlanRevision {
    revision: u32,
    observed_at: String,
    changes: Vec<DailyPlanChange>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct DailyPlanChange {
    id: String,
    title: String,
    causes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<DailyPlanDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    after: Option<DailyPlanDecision>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct DailyPlanDecision {
    id: String,
    title: String,
    lane: String,
    decision: String,
    reason: String,
    finish: Option<String>,
    carry: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DailyNativeRun {
    id: String,
    card: String,
    run_id: String,
    title: String,
    lane: String,
    started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ended_at: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DailyTicketView {
    id: String,
    title: String,
    lane: String,
    baseline: String,
    revised: String,
    start: Option<String>,
    finish: Option<String>,
    decision: String,
    blocker: Option<String>,
    reason: String,
    carry: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch: Option<DailyDispatchPreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch_receipt: Option<DailyDispatchStatus>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DailyDispatchPreview {
    preview_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DailyDispatchStatus {
    request_id: String,
    card: String,
    run_id: Option<String>,
    state: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DailyDispatchRequest {
    ticket_id: String,
    preview_id: String,
    submission_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DailyDispatchReceipt {
    request_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(deny_unknown_fields)]
pub(crate) struct OverviewPageRequest {
    pub(crate) page: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) view: Option<OverviewView>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OverviewView {
    Active,
    Attention,
    History,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct OverviewCounts {
    active: u32,
    attention: u32,
    history: u32,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct OverviewProjection {
    panes: Vec<OverviewPane>,
    association: OverviewAssociation,
    page: OverviewPage,
    #[serde(skip_serializing_if = "Option::is_none")]
    counts: Option<OverviewCounts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sources: Option<OverviewSources>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewSources {
    codex: OverviewSourceState,
    worktrees: OverviewSourceState,
    observed_at: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OverviewSourceState {
    Available,
    Unavailable,
    Unconfigured,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct OverviewPage {
    number: u32,
    count: u32,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewPane {
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preference: Option<OverviewPreference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    replacement: Option<OverviewReplacement>,
    task: TaskSummary,
    session: SessionSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_name: Option<String>,
    ticket: String,
    highlighted: bool,
    runtime: OverviewRuntime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worker: Option<OverviewWorker>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worktree: Option<OverviewWorktree>,
    control: SessionControl,
    usage_notice: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OverviewPreference {
    workspace_id: String,
    request_id: String,
    revision: u32,
    evidence: String,
    dismissed: bool,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewReplacement {
    session_id: String,
    run_id: String,
    page: u32,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct OverviewPreferenceReceipt {
    changed: bool,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewWorktree {
    preparation: WorktreePreparation,
    retention: WorktreeRetention,
    revision: String,
    branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project_readiness: Option<ProjectReadiness>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    verification: Option<OverviewWorktreeVerification>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    collaboration: Option<OverviewCollaboration>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewWorktreeVerification {
    run_id: String,
    status: ManagerDelegationResultStatus,
    detail: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewCollaboration {
    objective: String,
    role: String,
    integration_owner: String,
    attempt: u32,
    phase: CollaborationAttemptPhase,
    detail: Option<String>,
    run_id: Option<String>,
    commit: Option<String>,
    application: Option<WorkerApplicationReceipt>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectReadiness {
    mode: ProjectPreparationMode,
    status: ProjectReadinessStatus,
    detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    manager: Option<ProjectPackageManager>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    manager_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cache: Option<ProjectCacheUse>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    application: Option<WorkerApplicationReceipt>,
    phases: Vec<ProjectPreparationPhase>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkerApplicationReceipt {
    stage: WorkerApplicationStage,
    status: WorkerApplicationStatus,
    detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    input_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    artifact_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cleanup: Option<WorkerApplicationCleanup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u32>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkerApplicationStage {
    PreAssignment,
    PostWork,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkerApplicationStatus {
    WaitingCapacity,
    Starting,
    Verifying,
    Passed,
    Failed,
    Unavailable,
    Interrupted,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkerApplicationCleanup {
    Closed,
    Unverified,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ProjectReadinessStatus {
    Deferred,
    Preparing,
    Prepared,
    Unavailable,
    Failed,
    Interrupted,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ProjectPackageManager {
    Npm,
    Pnpm,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ProjectCacheUse {
    Cold,
    Warm,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectPreparationPhase {
    id: ProjectPreparationPhaseKind,
    status: ProjectPreparationPhaseStatus,
    detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u32>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ProjectPreparationPhaseKind {
    Downloads,
    Install,
    Lifecycle,
    Browser,
    Verification,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ProjectPreparationPhaseStatus {
    Running,
    Completed,
    Unavailable,
    Failed,
    Skipped,
    Waiting,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorktreePreparation {
    Preparing,
    Ready,
    Interrupted,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorktreeRetention {
    Active,
    Review,
    Unpublished,
    Modified,
    Unverified,
    Removing,
    Removed,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "runtime",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum OverviewWorker {
    Codex { run_id: String },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "availability", rename_all = "snake_case")]
pub(crate) enum OverviewRuntime {
    Available {
        snapshot: SessionSnapshot,
        usage: UsageMeasurement,
    },
    Unavailable {
        reason: String,
    },
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct OverviewAssociation {
    available: bool,
    reason: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn overview_view_request_and_counts_survive_ipc() {
        let payload = json!({
            "panes": [], "page": {"number": 1, "count": 1}, "association": {"available": true},
            "counts": {"active": 0, "attention": 14, "history": 2}
        });
        let response: OverviewProjection = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(response).unwrap()["counts"],
            payload["counts"]
        );
        for view in ["active", "attention", "history"] {
            let request = json!({"page": 2, "view": view});
            let decoded: OverviewPageRequest = serde_json::from_value(request.clone()).unwrap();
            assert_eq!(serde_json::to_value(decoded).unwrap(), request);
        }
        assert!(
            serde_json::from_value::<OverviewPageRequest>(json!({"page": 1, "view": "arbitrary"}))
                .is_err()
        );
    }

    #[test]
    fn overview_retains_explicit_source_health_and_accepts_older_hosts() {
        let mut payload = serde_json::json!({
            "panes": [], "page": {"number": 1, "count": 1}, "association": {"available": true}
        });
        let prior: OverviewProjection = serde_json::from_value(payload.clone()).unwrap();
        assert!(
            serde_json::to_value(prior)
                .unwrap()
                .get("sources")
                .is_none()
        );
        payload["sources"] = serde_json::json!({
            "codex": "unavailable", "worktrees": "unconfigured",
            "observedAt": "2026-12-15T10:00:00Z"
        });
        let view: OverviewProjection = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(view).unwrap()["sources"],
            payload["sources"]
        );
        payload["sources"]["codex"] = serde_json::json!("private diagnostic");
        assert!(serde_json::from_value::<OverviewProjection>(payload).is_err());
    }

    #[test]
    fn prepared_worktree_preserves_the_base_revision_and_retention() {
        let worktree = json!({
            "preparation": "ready", "retention": "modified",
            "revision": "0123456789012345678901234567890123456789",
            "branch": "praxis/worker/fixture"
        });
        let decoded = serde_json::from_value::<OverviewWorktree>(worktree.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), worktree);
    }

    #[test]
    fn the_overview_bridge_preserves_the_codex_identity_and_control_reason() {
        let mut incoming = json!({
            "reason": "The worker needs review.",
            "task": {"id": "task_fixture", "title": "Fixture task"},
            "session": {"id": "session_fixture", "taskId": "task_fixture"},
            "ticket": "task_fixture",
            "highlighted": false,
            "runtime": {"availability": "unavailable", "reason": "Waiting for native output."},
            "control": {
                "mode": "read_only", "canTakeover": false, "canGuide": false, "canReturn": false,
                "guidance": "none", "unavailableReason": "Takeover, guidance, and handback are unavailable for this Codex worker."
            },
            "worker": {"runtime": "codex", "runId": "native_fixture_run"}
        });
        let pane = serde_json::from_value::<OverviewPane>(incoming.clone()).unwrap();
        let outgoing = serde_json::to_value(pane).unwrap();
        assert_eq!(outgoing["worker"], incoming["worker"]);
        assert_eq!(outgoing["reason"], incoming["reason"]);
        assert_eq!(outgoing["control"], incoming["control"]);

        incoming.as_object_mut().unwrap().remove("worker");
        incoming["control"]
            .as_object_mut()
            .unwrap()
            .remove("unavailableReason");
        let pane = serde_json::from_value::<OverviewPane>(incoming).unwrap();
        let outgoing = serde_json::to_value(pane).unwrap();
        assert!(outgoing.get("worker").is_none());
        assert!(outgoing["control"].get("unavailableReason").is_none());
    }
}
