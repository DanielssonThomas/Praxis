use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupRequest {
    pub(crate) approved: bool,
    pub(crate) install_worker: bool,
    pub(crate) reuse_provider: bool,
}

#[derive(Deserialize, Serialize, PartialEq, Eq, Type)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProviderSetup {
    Ready,
    Reusable,
    SignIn,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetupInventory {
    node_version: String,
    system_node_version: Option<String>,
    hermes_version: Option<String>,
    hermes_ready: bool,
    axiom_required: bool,
    axiom_ready: bool,
    manager_profile: String,
    manager_ready: bool,
    worker_profile: String,
    worker_ready: bool,
    local_access_ready: bool,
    provider: ProviderSetup,
    model_command: Option<String>,
    worker_model_command: Option<String>,
    manual: bool,
    problem: Option<String>,
}

impl SetupInventory {
    pub(crate) fn can_connect(&self) -> bool {
        self.problem.is_none() && self.local_access_ready && self.provider == ProviderSetup::Ready
    }
}
