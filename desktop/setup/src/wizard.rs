use crate::install::{self, Channel};
use crate::phase::{self, Done, IDLE, PHASE, READY};
use battlelab_platform::{distro, message};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use windows_sys::Win32::{
    Foundation::*,
    System::{DataExchange::*, Threading::CreateMutexW},
};
static FRESH: AtomicBool = AtomicBool::new(false);
static COPIED: AtomicU32 = AtomicU32::new(0);
static BUSY: AtomicBool = AtomicBool::new(false);
fn clear() {
    let sequence = COPIED.swap(0, SeqCst);
    unsafe {
        if sequence != 0 && OpenClipboard(std::ptr::null_mut()) != 0 {
            if GetClipboardSequenceNumber() == sequence {
                EmptyClipboard();
            }
            CloseClipboard();
        }
    }
}
fn exit(app: &tauri::AppHandle) {
    if phase::cancel(&PHASE) {
        clear();
        install::release();
        app.exit(0);
    }
}
fn choices(w: &tauri::WebviewWindow, action: &str, options: Value) -> Result<Value, String> {
    match action {
        "inspect" => Ok(json!({
            "repair": distro()?.is_some(),
            "resume": std::env::args().nth(1).as_deref() == Some("--resume"),
            "version": env!("CARGO_PKG_VERSION"),
            "release": option_env!("BL_RELEASE").unwrap_or(""),
            "signed": !battlelab_verify::PUBLIC_KEY.trim().is_empty(),
        })),
        "deploy" => {
            // Nothing is installed before the terms on the first screen are accepted.
            if options["accepted"] != true {
                return Err("Accept the terms of use first.".into());
            }
            let channel = Channel::parse(options["channel"].as_str());
            let done = install::install(
                |n| {
                    let _ = w.eval(format!("window.milestone({n})"));
                },
                channel,
            )?;
            FRESH.store(done == Done::Fresh, SeqCst);
            Ok(json!({"repair": done != Done::Fresh, "healthy": done != Done::Unhealthy}))
        }
        "enable" if FRESH.load(SeqCst) => {
            install::run("enable")?;
            let login = install::run("login")?;
            let lines = login.lines().collect::<Vec<_>>();
            let name = lines
                .get(2)
                .and_then(|s| s.strip_prefix("Console key   "))
                .ok_or("Console key unavailable.")?;
            let password = lines
                .get(3)
                .and_then(|s| s.strip_prefix("Access password   "))
                .ok_or("Password unavailable.")?;
            Ok(json!({"name":name,"password":password}))
        }
        "off" if FRESH.load(SeqCst) => {
            let s: Value = serde_json::from_str(&install::run("status")?)
                .map_err(|_| "Cannot check relay status.")?;
            if s["configured"] == true {
                install::run("disable")?;
            }
            Ok(Value::Null)
        }
        "copied" if FRESH.load(SeqCst) => {
            let seq = unsafe { GetClipboardSequenceNumber() };
            COPIED.store(seq, SeqCst);
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(60));
                if COPIED.load(SeqCst) == seq {
                    clear();
                }
            });
            Ok(Value::Null)
        }
        "finish" if PHASE.load(SeqCst) == READY => {
            install::finish(
                options["startup"] == true,
                options["shortcut"] == true,
                options["open"] == true,
            )?;
            exit(w.app_handle());
            Ok(Value::Null)
        }
        _ => Err("That action is unavailable.".into()),
    }
}
#[tauri::command]
async fn setup(
    window: tauri::WebviewWindow,
    action: String,
    options: Value,
) -> Result<Value, String> {
    if window.label() != "setup" {
        return Err("Unknown window.".into());
    }
    match action.as_str() {
        "cancel" => {
            exit(window.app_handle());
            return Ok(Value::Null);
        }
        "fullscreen" => {
            let full = !window.is_fullscreen().unwrap_or(false);
            let _ = window.set_fullscreen(full);
            return Ok(json!(window.is_fullscreen().unwrap_or(full)));
        }
        // One fixed address in the default browser. The page never supplies it.
        "website" => {
            let _ = battlelab_platform::system("rundll32.exe")
                .args(["url.dll,FileProtocolHandler", "https://battlelabos.com"])
                .spawn();
            return Ok(Value::Null);
        }
        _ => (),
    }
    if BUSY.swap(true, SeqCst) {
        return Err("Setup is working.".into());
    }
    let result =
        tauri::async_runtime::spawn_blocking(move || choices(&window, &action, options)).await;
    BUSY.store(false, SeqCst);
    result.map_err(|_| "Setup could not complete the request.")?
}
const WIDTH: f64 = 1280.;
const HEIGHT: f64 = 800.;
/// Setup always opens as a window. Shrink it to the usable desktop and centre it.
/// F11 is the only way into full screen.
fn fit(window: &tauri::WebviewWindow) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area().size;
    // Leave room for the title bar and the window frame.
    let wide = (f64::from(area.width) / scale - 24.).min(WIDTH);
    let high = (f64::from(area.height) / scale - 56.).min(HEIGHT);
    if wide < WIDTH || high < HEIGHT {
        let _ = window.set_min_size(Some(tauri::LogicalSize::new(
            wide.min(960.),
            high.min(600.),
        )));
        let _ = window.set_size(tauri::LogicalSize::new(wide, high));
    }
    let _ = window.center();
}
fn plain() {
    if !message("Install or repair the unsigned BattleLab development build for this Windows user? This may take several minutes. Existing projects are preserved.",true){return}
    if !message("Terms of use. BattleLab is free software under the GNU Affero General Public License version 3. It is provided as is, without warranty of any kind, as far as the law allows. Agents run commands and change files on your behalf, and you are responsible for what they do and for the accounts you connect. Keep backups. The full terms are in the setup window and at battlelabos.com. Do you accept these terms?",true){return}
    // Only a fresh runtime is asked. The default button answers No, which is stable.
    let channel = if matches!(distro(), Ok(None))
        && message("Follow the main development branch for BattleLab updates? Main is newer and is not release-verified. Choose No to follow stable, verified releases.", true)
    {
        Channel::Main
    } else {
        Channel::Stable
    };
    let mut result = install::install(|_| {}, channel);
    while matches!(result, Ok(Done::Unhealthy)) {
        if !message("The app was repaired and your data was kept, but BattleLab did not answer in WSL. Check it again?", true) {
            return;
        }
        result = install::install(|_| {}, channel);
    }
    match result {
        Err(e) => {
            message(&e, false);
        }
        Ok(done) => {
            if done == Done::Fresh && message("Turn on remote access? Anyone with the login can control this Linux runtime and reach services on your network. Choose No to stay local.",true) {
                match install::run("enable").and_then(|_|install::run("login")) {
                    Ok(login)=>{message(&format!("Relay connection not tested.\n{login}"),false);},
                    Err(e)=>{message(&e,false);}
                }
            }
            let start = message("Start BattleLab when you sign in to Windows?", true);
            if let Err(e) = install::finish(start, false, true) {
                message(&e, false);
            }
        }
    }
}
pub fn run() {
    unsafe {
        let name: Vec<_> = "Local\\BattleLabSetup".encode_utf16().chain([0]).collect();
        let m = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if m.is_null() || GetLastError() == ERROR_ALREADY_EXISTS {
            return;
        }
    }
    if std::env::args().nth(1).as_deref() == Some("--plain") {
        return plain();
    }
    let result = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![setup])
        .setup(|app| {
            let window =
                WebviewWindowBuilder::new(app, "setup", WebviewUrl::App("index.html".into()))
                    .use_https_scheme(true)
                    .title("BattleLab Setup")
                    // The page is dark. Without this the window opens white for a moment.
                    .background_color(tauri::window::Color(6, 7, 9, 255))
                    .fullscreen(false)
                    .inner_size(WIDTH, HEIGHT)
                    .min_inner_size(960., 600.)
                    .center()
                    // The relay check must also work where the relay's name resolves to a
                    // private address (split DNS on the relay's own LAN). Chromium otherwise
                    // refuses that fetch and WebSocket from this page. The CSP's connect-src
                    // still limits the page to itself, the IPC channel and the relay.
                    .additional_browser_args(
                        "--autoplay-policy=no-user-gesture-required \
                         --disable-features=LocalNetworkAccessChecks",
                    )
                    .on_navigation(|u| {
                        matches!(
                            (u.scheme(), u.host_str()),
                            ("tauri", Some("localhost")) | ("https", Some("tauri.localhost"))
                        )
                    })
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                    .build()?;
            fit(&window);
            let handle = app.handle().clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    exit(&handle)
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!());
    if result.is_err() && PHASE.load(SeqCst) == IDLE {
        plain()
    }
}
