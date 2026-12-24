//! Native-only updater. No webview command or credential participates.
use super::host::message;
use battlelab_verify::{verify, PUBLIC_KEY};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

const BASE: &str = "https://battlelabos.com/download/windows";
async fn check(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let updater = app
        .updater_builder()
        .endpoints(vec![format!("{BASE}/latest.json").parse()?])?
        .pubkey(PUBLIC_KEY.trim())
        .timeout(Duration::from_secs(90))
        .build()?;
    let Some(update) = updater.check().await? else {
        message("BattleLab for Windows is up to date.", false);
        return Ok(());
    };
    let expected = format!("{BASE}/{}/BattleLabApp.exe", update.version);
    if update.download_url.as_str() != expected {
        return Err("unexpected download location".into());
    }
    // Tauri verifies the minisign signature and its trusted version comment.
    // The additional check pins the role and enforces a stable, strictly newer version.
    let bytes = update.download(|_, _| {}, || {}).await?;
    verify(
        PUBLIC_KEY,
        &update.signature,
        &bytes,
        "BattleLabApp.exe",
        &update.version,
        Some(env!("CARGO_PKG_VERSION")),
    )?;
    if message(&format!("Install BattleLab for Windows {}? This closes the window. Your Linux distribution and data are preserved.",update.version),true){
        update.install(bytes)?;
    }
    Ok(())
}

pub fn run(app: &AppHandle) {
    if PUBLIC_KEY.trim().is_empty() {
        message(
            "This development build has no signed release channel.",
            false,
        );
    } else if tauri::async_runtime::block_on(check(app)).is_err() {
        message(
            "Update unavailable or verification failed. The installed version was kept.",
            false,
        );
    }
}
