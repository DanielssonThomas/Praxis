use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum PresentationOperation {
    Poll {
        desktop_id: String,
    },
    Leave {
        desktop_id: String,
    },
    Acknowledge {
        desktop_id: String,
        submission_id: String,
        status: PresentationAcknowledgment,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PresentationAcknowledgment {
    Displayed,
    Dismissed,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PresentationTarget {
    Manager,
    Overview,
    Today,
    Kanban,
    Reports,
    Setup,
    Health,
    Settings,
    Activity,
    ActivityReview,
    WorkerQuestion,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PresentationOffer {
    workspace_id: String,
    submission_id: String,
    target: PresentationTarget,
    review_id: Option<String>,
    question_id: Option<String>,
    question: Option<PresentationQuestion>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PresentationQuestion {
    session_id: String,
    worker: String,
    message: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PresentationState {
    offer: Option<PresentationOffer>,
    displayed_question: Option<String>,
    automatic: bool,
    accepted: bool,
}
