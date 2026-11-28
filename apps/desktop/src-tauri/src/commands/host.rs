use crate::models::host_status::{HostStatus, SetupEnvironment};
use crate::models::ipc_error::{IpcError, IpcErrorCode};
use crate::models::setup::{
    SetupCatalogRequest, SetupCodexRequest, SetupCodexStatus, SetupInventory, SetupModelCatalog,
    SetupProviderPage, SetupRequest,
};
use crate::services::host_http::HostClient;
use crate::services::setup::{DesktopSetup, open_provider_page, setup_failed};
use crate::state::host::ManagedHost;
use tauri::{AppHandle, Manager, State};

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
pub(crate) fn retry_host(host: State<'_, ManagedHost>) -> Result<(), IpcError> {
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
pub(crate) async fn apply_setup(
    request: SetupRequest,
    setup: State<'_, DesktopSetup>,
    host: State<'_, ManagedHost>,
) -> Result<SetupInventory, IpcError> {
    let setup = setup.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || setup.apply(request))
        .await
        .map_err(setup_failed)??;
    if result.can_connect() {
        host.reload()
            .map_err(|message| IpcError::new(IpcErrorCode::HostRetryFailed, message))?;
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
pub(crate) async fn setup_codex_sign_in(
    request: SetupCodexRequest,
    setup: State<'_, DesktopSetup>,
) -> Result<SetupCodexStatus, IpcError> {
    let setup = setup.inner().clone();
    tauri::async_runtime::spawn_blocking(move || setup.codex(request))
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
