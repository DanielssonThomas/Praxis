use crate::models::host_diagnostics::HostFailureRecord;
use crate::models::host_status::{HostStatus, SetupEnvironment};
use crate::models::ipc_error::{IpcError, IpcErrorCode};
use crate::models::setup::{
    HermesRecoveryStatus, HermesWorkerDestinationReview, HermesWorkerRuntimeChoice,
    SetupCatalogRequest, SetupCodexRequest, SetupCodexStatus, SetupConnectionTest, SetupInventory,
    SetupModelCatalog, SetupProgress, SetupProviderPage, SetupRequest,
};
use crate::models::system_health::{HealthCheck, SystemHealth};
use crate::models::workflow_error::{WorkflowError, WorkflowErrorCode};
use crate::services::host_http::HostClient;
use crate::services::setup::{DesktopSetup, open_provider_page, settle_manager, setup_failed};
use crate::services::system_health;
use crate::state::host::ManagedHost;
use crate::state::operator::OperatorSessions;
use std::time::Duration;
use tauri::{AppHandle, Manager, State, WebviewWindow, ipc::Channel};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;

#[tauri::command]
#[specta::specta]
pub(crate) fn setup_environment(app: AppHandle) -> Result<SetupEnvironment, IpcError> {
    let resource_dir = app.path().resource_dir().map_err(|_| {
        IpcError::new(
            IpcErrorCode::HostUnavailable,
            "Praxis could not locate its desktop resources.",
        )
    })?;
    Ok(SetupEnvironment::native(
        resource_dir.join("host").to_string_lossy().into_owned(),
    ))
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn host_status(
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
) -> Result<HostStatus, IpcError> {
    client.status(&host).await
}

#[tauri::command]
#[specta::specta]
pub(crate) fn host_diagnostics(host: State<'_, ManagedHost>) -> Option<HostFailureRecord> {
    host.last_failure()
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn inspect_system_health(
    app: AppHandle,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
) -> Result<SystemHealth, IpcError> {
    Ok(system_health::inspect(&host, &client, app.package_info().version.to_string()).await)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn export_system_health(
    window: WebviewWindow,
    host: State<'_, ManagedHost>,
    checks: Vec<HealthCheck>,
) -> Result<bool, WorkflowError> {
    let report =
        system_health::report_for_export(&host, window.package_info().version.to_string(), checks)
            .ok_or_else(|| {
                WorkflowError::new(
                    WorkflowErrorCode::InvalidInput,
                    "Run all System health checks before exporting.",
                )
            })?;
    let failed = || {
        WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Praxis could not save the export. Choose a new local file name and try again.",
        )
    };
    let (send, receive) = oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Save redacted diagnostic report")
        .set_file_name("praxis-system-health.json")
        .add_filter("JSON report", &["json"])
        .save_file(move |selection| {
            let _ = send.send(selection);
        });
    let Some(selection) = receive.await.map_err(|_| failed())? else {
        return Ok(false);
    };
    let destination = selection.into_path().map_err(|_| failed())?;
    tauri::async_runtime::spawn_blocking(move || system_health::save_report(&destination, &report))
        .await
        .map_err(|_| failed())?
        .map_err(|_| failed())?;
    Ok(true)
}

#[tauri::command]
#[specta::specta]
pub(crate) fn retry_host(
    host: State<'_, ManagedHost>,
    setup: State<'_, DesktopSetup>,
) -> Result<(), IpcError> {
    let _lease = setup.reserve()?;
    host.retry()
        .map_err(|message| IpcError::new(IpcErrorCode::HostRetryFailed, message))
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn inspect_setup(
    setup: State<'_, DesktopSetup>,
) -> Result<SetupInventory, IpcError> {
    let setup = setup.inner().clone();
    tauri::async_runtime::spawn_blocking(move || setup.inspect())
        .await
        .map_err(setup_failed)?
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn hermes_recovery(
    approved: bool,
    setup: State<'_, DesktopSetup>,
) -> Result<HermesRecoveryStatus, IpcError> {
    let setup = setup.inner().clone();
    tauri::async_runtime::spawn_blocking(move || setup.hermes_recovery(approved))
        .await
        .map_err(setup_failed)?
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn pick_hermes_worker_destination(
    archive_for: Option<String>,
    window: WebviewWindow,
    sessions: State<'_, OperatorSessions>,
    setup: State<'_, DesktopSetup>,
) -> Result<Option<HermesWorkerDestinationReview>, WorkflowError> {
    sessions.resolve("").ok_or_else(|| {
        WorkflowError::new(
            WorkflowErrorCode::Locked,
            "Open the prepared local connection before choosing runtime storage.",
        )
    })?;
    let title = if archive_for.is_some() {
        "Choose the reviewed Hermes release archive folder"
    } else {
        "Choose a folder for the Hermes worker runtime"
    };
    let (send, receive) = oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(title)
        .pick_folder(move |selection| {
            let _ = send.send(selection);
        });
    let Some(selection) = receive.await.map_err(|_| {
        WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Praxis could not open the runtime folder picker.",
        )
    })?
    else {
        return Ok(None);
    };
    let directory = selection
        .into_path()
        .ok()
        .and_then(|path| path.into_os_string().into_string().ok())
        .ok_or_else(|| {
            WorkflowError::new(
                WorkflowErrorCode::InvalidInput,
                "Choose a local runtime folder with a supported path.",
            )
        })?;
    let setup = setup.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        setup.review_worker_runtime_destination(directory, archive_for)
    })
    .await
    .map_err(|_| {
        WorkflowError::new(
            WorkflowErrorCode::Unavailable,
            "Praxis could not review the selected runtime folder.",
        )
    })?
    .map(Some)
    .map_err(|error| WorkflowError::new(WorkflowErrorCode::InvalidInput, error.message))
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn apply_setup(
    request: SetupRequest,
    progress: Channel<SetupProgress>,
    setup: State<'_, DesktopSetup>,
    host: State<'_, ManagedHost>,
    client: State<'_, HostClient>,
) -> Result<SetupInventory, IpcError> {
    let setup = setup.inner().clone();
    let setup_progress = progress.clone();
    let reconnect = request.guided_worker.is_none()
        && request.hermes_worker_runtime != Some(HermesWorkerRuntimeChoice::Stage);
    let (result, lease) = tauri::async_runtime::spawn_blocking(move || {
        setup.apply(request, |stage| {
            let _ = setup_progress.send(stage);
        })
    })
    .await
    .map_err(setup_failed)??;
    if reconnect && result.can_connect() {
        let _ = progress.send(SetupProgress::Connecting);
        let starting = host
            .reload()
            .map_err(|message| IpcError::new(IpcErrorCode::HostRetryFailed, message))?;
        tauri::async_runtime::spawn_blocking(move || starting.recv_timeout(Duration::from_secs(3)))
            .await
            .map_err(setup_failed)?
            .map_err(|_| {
                IpcError::new(
                    IpcErrorCode::HostRetryFailed,
                    "Praxis prepared the connection. Retry the local host to connect.",
                )
            })?;
        let client = client.inner();
        let host = host.inner();
        settle_manager(lease, move || async move {
            client
                .status(host)
                .await
                .is_ok_and(|status| status.manager_connected())
        })
        .await?;
    }
    Ok(result)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn setup_model_catalog(
    request: SetupCatalogRequest,
    setup: State<'_, DesktopSetup>,
) -> Result<SetupModelCatalog, IpcError> {
    let setup = setup.inner().clone();
    tauri::async_runtime::spawn_blocking(move || setup.models(request))
        .await
        .map_err(setup_failed)?
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn test_setup_connection(
    request: SetupCatalogRequest,
    setup: State<'_, DesktopSetup>,
) -> Result<SetupConnectionTest, IpcError> {
    let setup = setup.inner().clone();
    tauri::async_runtime::spawn_blocking(move || setup.test_connection(request))
        .await
        .map_err(setup_failed)?
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn setup_codex_sign_in(
    request: SetupCodexRequest,
    progress: Channel<SetupProgress>,
    setup: State<'_, DesktopSetup>,
) -> Result<SetupCodexStatus, IpcError> {
    let setup = setup.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        setup.codex(request, |stage| {
            let _ = progress.send(stage);
        })
    })
    .await
    .map_err(setup_failed)?
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn open_setup_provider_page(page: SetupProviderPage) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || open_provider_page(page))
        .await
        .map_err(setup_failed)?
}
