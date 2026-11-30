mod commands;
mod models;
mod services;
mod state;

use services::host_http::HostClient;
use services::setup::DesktopSetup;
use specta_typescript::Typescript;
use state::host::ManagedHost;
use state::manager_stream::ManagerStreams;
use state::operator::OperatorSessions;
use std::path::Path;
use tauri::{Manager, RunEvent};

pub fn export_ipc_bindings(destination: impl AsRef<Path>) -> Result<(), specta_typescript::Error> {
    commands::registry().export(Typescript::default(), destination)
}

pub fn private_helper_exit_code() -> Option<i32> {
    #[cfg(all(windows, target_arch = "x86_64"))]
    if services::worker_application::requested() {
        return Some(services::worker_application::run());
    }
    None
}

pub fn run() -> tauri::Result<()> {
    let context = tauri::generate_context!();
    let builder = tauri::Builder::default();
    #[cfg(all(windows, target_arch = "x86_64"))]
    let builder = if context.config().plugins.0.contains_key("updater") {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };
    builder
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let root = app.path().resource_dir()?.join("host");
            let setup_data = app.path().app_local_data_dir()?.join("setup");
            app.manage(HostClient::new()?);
            app.manage(DesktopSetup::new(root.clone(), setup_data.clone()));
            app.manage(OperatorSessions::with_device(&setup_data));
            app.manage(ManagedHost::start(root, setup_data)?);
            app.manage(ManagerStreams::default());
            Ok(())
        })
        .invoke_handler(commands::registry().invoke_handler())
        .build(context)?
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<DesktopSetup>().stop_sign_in();
                app.state::<ManagedHost>().shutdown();
            }
        });
    Ok(())
}
