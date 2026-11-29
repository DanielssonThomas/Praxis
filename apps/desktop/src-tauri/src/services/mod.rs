pub(crate) mod activity;
mod browser;
pub(crate) mod host_http;
pub(crate) mod kanban;
pub(crate) mod local_host;
pub(crate) mod manager;
pub(crate) mod overview;
pub(crate) mod provider_investigation;
pub(crate) mod reports;
pub(crate) mod session_control;
pub(crate) mod settings;
pub(crate) mod setup;
mod setup_codex;
pub(crate) mod update;
#[cfg(windows)]
mod windows_runtime;
pub(crate) mod workspace_discovery;
pub(crate) mod workspace_relocation;
pub(crate) mod workspaces;
