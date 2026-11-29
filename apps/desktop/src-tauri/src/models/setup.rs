use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupRequest {
    pub(crate) approved: bool,
    pub(crate) provider: Option<SetupProviderSelection>,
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

#[derive(Deserialize, Type)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum SetupCodexRequest {
    Start {
        approved: bool,
        #[serde(rename = "installHermes")]
        install_hermes: bool,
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupInventory {
    node_version: String,
    system_node_version: Option<String>,
    hermes_version: Option<String>,
    hermes_minimum_version: String,
    hermes_ready: bool,
    hermes_update_required: bool,
    hermes_codex_sign_in: bool,
    axiom_required: bool,
    axiom_ready: bool,
    manager_profile: String,
    manager_ready: bool,
    worker_profile: String,
    worker_ready: bool,
    local_access_ready: bool,
    provider: ProviderSetup,
    installed_tools: Vec<InstalledAgentTool>,
    providers: Vec<SetupProviderOption>,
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
