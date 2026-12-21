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
