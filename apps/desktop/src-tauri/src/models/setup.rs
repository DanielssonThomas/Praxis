use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupRequest {
    pub(crate) approved: bool,
    pub(crate) provider: Option<SetupProviderSelection>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupProviderSelection {
    kind: SetupProviderKind,
    manager_model: Option<String>,
    worker_model: Option<String>,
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
    Medium,
    High,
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
    manager_effort: Option<String>,
    worker_effort: Option<String>,
    models: Vec<String>,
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
    hermes_ready: bool,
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
