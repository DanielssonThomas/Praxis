use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HermesRecoveryStatus {
    Unavailable,
    Available,
    Ready,
    Failed,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupRequest {
    pub(crate) approved: bool,
    pub(crate) provider: Option<SetupProviderSelection>,
    pub(crate) agent_import: Option<SetupAgentImportChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) connection_update: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) guided_worker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) hermes_worker_runtime: Option<HermesWorkerRuntimeChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) hermes_worker_destination: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HermesWorkerDestinationReview {
    directory: String,
    available_bytes: String,
    required_bytes: String,
    temporary_peak_bytes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archive_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archive_files: Option<Vec<String>>,
    pub(crate) approval: Option<String>,
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HermesWorkerRuntimeChoice {
    Stage,
    Use,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HermesWorkerRuntimeReview {
    status: HermesWorkerRuntimeStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    directory: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HermesWorkerRuntimeStatus {
    Unavailable,
    Retained,
    Staged,
    Active,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupAgentImportChoice {
    id: String,
    enabled: bool,
    selected_ids: Vec<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupAgentImportPreview {
    id: String,
    sources: Vec<SetupAgentImportSource>,
    choice: Option<SetupAgentImportChoice>,
    problem: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupAgentImportSource {
    id: InstalledAgentTool,
    items: Vec<SetupAgentImportItem>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupAgentImportItem {
    id: String,
    kind: SetupAgentImportKind,
    name: String,
    targets: Vec<SetupAgentImportTarget>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupAgentImportKind {
    Skill,
    Mcp,
    Instructions,
    Memory,
    Settings,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupAgentImportReceipt {
    id: String,
    items: Vec<SetupAgentImportResult>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupAgentImportResult {
    id: String,
    name: String,
    role: SetupAgentImportRole,
    kind: SetupAgentImportKind,
    status: SetupAgentImportResultStatus,
    message: Option<String>,
    authorization: Option<SetupAgentImportAuthorization>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupAgentImportResultStatus {
    Applied,
    Unchanged,
    Conflict,
    Failed,
    Partial,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupAgentImportAuthorization {
    Oauth,
    Credentials,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupAgentImportTarget {
    id: String,
    role: SetupAgentImportRole,
    profile: String,
    status: SetupAgentImportStatus,
    reason: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupAgentImportRole {
    Manager,
    Worker,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupAgentImportStatus {
    Eligible,
    Conflict,
    Unsupported,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupProgress {
    CheckingRequirements,
    CheckingProvider,
    CheckingHermes,
    DownloadingHermes,
    DownloadingPython,
    InstallingDependencies,
    VerifyingHermes,
    PreparingManager,
    PreparingWorker,
    VerifyingProfiles,
    SavingLocalAccess,
    PreparingSignIn,
    Connecting,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupProviderSelection {
    kind: SetupProviderKind,
    manager_model: Option<String>,
    worker_model: Option<String>,
    manager_effort: Option<SetupEffort>,
    worker_effort: Option<SetupEffort>,
    api_key: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupProviderKind {
    ExistingHermes,
    HermesCodex,
    #[serde(rename = "openai")]
    OpenAi,
    Anthropic,
    Ollama,
    #[serde(rename = "lmstudio")]
    LmStudio,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupEffort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    #[serde(rename = "xhigh")]
    ExtraHigh,
    Max,
    Ultra,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupCatalogRequest {
    pub(crate) kind: SetupProviderKind,
    pub(crate) api_key: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupModelChoice {
    id: String,
    efforts: Vec<SetupEffort>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupModelCatalog {
    models: Vec<SetupModelChoice>,
    live: bool,
    problem: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupConnectionStatus {
    Usable,
    NeedsCredential,
    NeedsSignIn,
    Unavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupConnectionTest {
    status: SetupConnectionStatus,
    models: Vec<SetupModelChoice>,
    message: Option<String>,
}

#[derive(Deserialize, Type)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum SetupCodexRequest {
    Start {
        approved: bool,
        #[serde(rename = "installHermes")]
        install_hermes: bool,
    },
    Repair {
        approved: bool,
    },
    Status {
        attempt: u32,
    },
    Recover,
    Cancel {
        attempt: u32,
    },
    OpenBrowser {
        attempt: u32,
    },
}

#[derive(Clone, Debug, Serialize, Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupCodexStage {
    Idle,
    Preparing,
    Pending,
    Complete,
    Cancelled,
    Expired,
    Failed,
}

#[derive(Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetupCodexStatus {
    pub(crate) stage: SetupCodexStage,
    pub(crate) attempt: Option<u32>,
    pub(crate) can_open_browser: bool,
    pub(crate) device_code: Option<String>,
    pub(crate) problem: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum InstalledAgentTool {
    Codex,
    ClaudeCode,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupProviderOption {
    kind: SetupProviderKind,
    manager_model: String,
    worker_model: String,
    manager_effort: Option<SetupEffort>,
    worker_effort: Option<SetupEffort>,
    models: Vec<SetupModelChoice>,
    credential_detected: bool,
}

#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupProviderPage {
    OpenAiKeys,
    OpenAiCredits,
    AnthropicKeys,
    AnthropicCredits,
}

#[derive(Deserialize, Serialize, PartialEq, Eq, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProviderSetup {
    Ready,
    Choose,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum GuidedWorkerStatus {
    Available,
    Ready,
    Unavailable,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GuidedWorkerReview {
    name: String,
    review_id: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    status: GuidedWorkerStatus,
    problem: Option<String>,
    identity: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupInventory {
    node_version: String,
    system_node_version: Option<String>,
    hermes_version: Option<String>,
    hermes_minimum_version: String,
    hermes_worker_runtime: Option<HermesWorkerRuntimeReview>,
    hermes_ready: bool,
    hermes_update_required: bool,
    hermes_codex_sign_in: bool,
    axiom_required: bool,
    axiom_ready: bool,
    manager_profile: String,
    manager_ready: bool,
    manager_model_ready: bool,
    worker_profile: String,
    worker_ready: bool,
    worker_model_ready: bool,
    likely_projects: u32,
    local_access_ready: bool,
    provider: ProviderSetup,
    installed_tools: Vec<InstalledAgentTool>,
    providers: Vec<SetupProviderOption>,
    agent_import: Option<SetupAgentImportPreview>,
    linked_agent_import: Option<SetupAgentImportPreview>,
    use_linked_agent_import: bool,
    agent_import_receipt: Option<SetupAgentImportReceipt>,
    guided_worker: Option<GuidedWorkerReview>,
    manual: bool,
    problem: Option<String>,
}

impl SetupInventory {
    pub(crate) fn can_connect(&self) -> bool {
        self.problem.is_none()
            && self.local_access_ready
            && self.worker_ready
            && self.provider == ProviderSetup::Ready
    }
}
