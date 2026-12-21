pub(crate) mod activity;
mod browser;
pub(crate) mod desktop_presentation;
pub(crate) mod desktop_request;
pub(crate) mod dispatcher_transfer;
pub(crate) mod host_diagnostics;
pub(crate) mod host_http;
pub(crate) mod kanban;
pub(crate) mod local_host;
pub(crate) mod manager;
pub(crate) mod manager_briefing;
pub(crate) mod mcp_clients;
pub(crate) mod overview;
pub(crate) mod project_knowledge;
pub(crate) mod provider_investigation;
pub(crate) mod reports;
pub(crate) mod session_control;
pub(crate) mod settings;
pub(crate) mod setup;
mod setup_codex;
mod setup_runtime_destination;
pub(crate) mod system_health;
pub(crate) mod update;
#[cfg(windows)]
mod windows_runtime;
#[cfg(all(windows, target_arch = "x86_64"))]
pub(crate) mod worker_application;
#[cfg(all(test, not(all(windows, target_arch = "x86_64"))))]
#[path = "worker_application/ownership.rs"]
mod worker_ownership;
pub(crate) mod workspace_discovery;
pub(crate) mod workspace_relocation;
pub(crate) mod workspaces;
