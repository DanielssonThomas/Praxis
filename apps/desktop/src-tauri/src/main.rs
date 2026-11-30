#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() -> tauri::Result<()> {
    if let Some(code) = praxis_desktop::private_helper_exit_code() {
        std::process::exit(code);
    }
    praxis_desktop::run()
}
