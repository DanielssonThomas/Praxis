use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(tag = "action", content = "data", rename_all = "camelCase")]
pub(crate) enum DiscoveryRequest {
    Read(DiscoveryWorkspace),
    Scan(ScanRepositories),
    Cancel(DiscoveryScanRef),
    Register(RegisterRepositories),
}

#[derive(Deserialize, Serialize, Type)]
#[serde(deny_unknown_fields)]
pub(crate) struct DiscoveryWorkspace {
    id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ScanRepositories {
    id: String,
    scan_id: String,
    roots: Vec<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DiscoveryScanRef {
    id: String,
    scan_id: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RegisterRepositories {
    id: String,
    scan_id: String,
    entries: Vec<RepositorySelection>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(deny_unknown_fields)]
pub(crate) struct RepositorySelection {
    candidate: String,
    alias: String,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiscoveryReport {
    scanned_roots: Vec<String>,
    scanned_directories: u32,
    excluded: Vec<DiscoveryIssue>,
    excluded_count: u32,
    failures: Vec<DiscoveryIssue>,
    failure_count: u32,
    skipped_count: Option<u32>,
    inaccessible_count: Option<u32>,
    retryable_roots: Option<Vec<String>>,
    limited: bool,
    partial: bool,
    cancelled: bool,
    candidates: Vec<RepositoryCandidate>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct DiscoveryIssue {
    path: String,
    reason: DiscoveryIssueReason,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DiscoveryIssueReason {
    OutsideScope,
    Unavailable,
    InvalidMetadata,
    Redirected,
    Limit,
    Generated,
    Managed,
    UnsupportedPath,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepositoryCandidate {
    key: String,
    group: String,
    label: String,
    path: String,
    linked: bool,
    parent: Option<String>,
    remote_label: Option<String>,
    alias: Option<String>,
    already_registered: Option<bool>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct RepositoryRegistry {
    repositories: Vec<RegisteredRepository>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct RegisteredRepository {
    id: String,
    name: String,
    alias: String,
    checkouts: Vec<RegisteredCheckout>,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct RegisteredCheckout {
    id: String,
    path: String,
}

#[derive(Deserialize, Serialize, Type)]
pub(crate) struct DiscoveryCancellation {
    cancelled: bool,
}

#[derive(Serialize, Type)]
#[serde(tag = "stage", content = "data", rename_all = "camelCase")]
pub(crate) enum DiscoveryResult {
    Report(DiscoveryReport),
    Registry(RepositoryRegistry),
    Cancellation(DiscoveryCancellation),
}
