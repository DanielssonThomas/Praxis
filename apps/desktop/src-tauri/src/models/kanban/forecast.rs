use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanForecastEdit {
    workspace_id: String,
    board: String,
    expected_revision: u32,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KanbanForecastRequest {
    workspace_id: String,
    board: String,
    card_id: String,
    expected_revision: u32,
    request_id: String,
    basis: String,
    ranges: KanbanForecastRanges,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KanbanForecastRanges {
    active_minutes: KanbanForecastRange,
    elapsed_minutes: KanbanForecastRange,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_tokens: Option<KanbanForecastRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_tokens: Option<KanbanForecastRange>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(deny_unknown_fields)]
struct KanbanForecastRange {
    low: f64,
    high: f64,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KanbanForecastReceipt {
    native_id: String,
    revision: u32,
}

#[derive(Debug, Serialize, Deserialize, Type)]
pub(crate) struct KanbanEstimateSection {
    pub(crate) heading: String,
    pub(crate) rows: Vec<KanbanEstimateRow>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
pub(crate) struct KanbanEstimateRow {
    pub(crate) label: String,
    pub(crate) value: String,
}
