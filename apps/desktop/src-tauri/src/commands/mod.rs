pub(crate) mod activity;
mod desktop_presentation;
mod desktop_request;
pub(crate) mod host;
pub(crate) mod jira_investigation;
mod kanban;
pub(crate) mod manager;
mod manager_briefing;
mod mcp_clients;
pub(crate) mod overview;
mod provider_investigation;
mod reports;
mod settings;
mod update;
mod workspaces;

use tauri::Wry;
use tauri_specta::{Builder, ErrorHandlingMode, collect_commands};

pub(crate) fn registry() -> Builder<Wry> {
    Builder::new()
        .commands(collect_commands![
            host::host_status,
            host::host_diagnostics,
            host::inspect_system_health,
            host::export_system_health,
            host::retry_host,
            host::setup_environment,
            host::inspect_setup,
            host::pick_hermes_worker_destination,
            host::hermes_recovery,
            host::apply_setup,
            host::setup_model_catalog,
            host::test_setup_connection,
            host::setup_codex_sign_in,
            host::open_setup_provider_page,
            kanban::kanban_list,
            kanban::kanban_ticket_execution,
            kanban::kanban_unlock,
            kanban::kanban_lock,
            kanban::kanban_link_issue,
            kanban::kanban_import_preview,
            kanban::kanban_intake,
            kanban::kanban_save_forecast,
            kanban::kanban_open_issue,
            manager::unlock_manager,
            manager::manager_catalog,
            manager::manager_dispatcher_transfer,
            manager_briefing::read_manager_briefing,
            manager_briefing::confirm_manager_briefing,
            manager::manager_workflow,
            manager::manager_delegation,
            manager::lock_manager,
            manager::manager_turn,
            manager::reset_manager,
            overview::unlock_overview,
            overview::lock_overview,
            overview::read_overview,
            overview::change_overview_preference,
            overview::read_daily_plan,
            overview::request_daily_dispatch,
            overview::control_session,
            activity::unlock_activity,
            activity::lock_activity,
            activity::read_activity,
            activity::read_activity_operations,
            activity::observe_read,
            activity::inspect_activity,
            activity::decide_activity,
            desktop_presentation::exchange_desktop_presentation,
            desktop_request::review_desktop_request,
            mcp_clients::review_mcp_clients,
            reports::unlock_reports,
            reports::lock_reports,
            reports::read_reports,
            reports::save_report_preferences,
            reports::clear_report_history,
            settings::read_settings,
            settings::save_settings,
            settings::save_display_theme,
            workspaces::workspace_repository_discovery,
            workspaces::workspace_project_knowledge,
            workspaces::read_workspace_registry,
            workspaces::unlock_workspace_registry,
            workspaces::create_workspace,
            workspaces::workspace_relocation,
            workspaces::workspace_storage_review,
            workspaces::select_workspace,
            workspaces::choose_workspace_onboarding,
            workspaces::pick_workspace_root,
            provider_investigation::read_provider_investigation,
            provider_investigation::unlock_provider_investigation,
            provider_investigation::decide_provider_investigation,
            provider_investigation::revoke_provider_investigation,
            provider_investigation::run_provider_investigation,
            jira_investigation::read_jira_investigation,
            jira_investigation::set_jira_mirror_enabled,
            jira_investigation::unlock_jira_investigation,
            jira_investigation::decide_jira_investigation,
            jira_investigation::revoke_jira_investigation,
            jira_investigation::run_jira_investigation,
            update::check_desktop_update,
            update::update_desktop,
        ])
        .error_handling(ErrorHandlingMode::Result)
}
