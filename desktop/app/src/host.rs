use crate::pipe::{self, Pipe};
use crate::wire::external;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::{thread, time::Duration};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier};
use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
use windows_sys::Win32::{
    Foundation::*,
    System::Threading::{CreateMutexW, CREATE_NO_WINDOW},
    UI::WindowsAndMessaging::*,
};

const TITLE: &str = "BattleLab for Windows";
const RUN: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
struct State {
    pipe: Arc<Pipe>,
    stopping: AtomicBool,
    changing: AtomicBool,
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
pub(crate) fn message(text: &str, confirm: bool) -> bool {
    let flags = if confirm {
        MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2
    } else {
        MB_OK | MB_ICONINFORMATION
    };
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide(text).as_ptr(),
            wide(TITLE).as_ptr(),
            flags | MB_SETFOREGROUND,
        ) == IDYES
    }
}
fn system(exe: &str) -> Command {
    let mut cmd = Command::new(
        std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join(exe),
    );
    cmd.creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    cmd
}
fn wsl(action: &str) -> Command {
    let mut c = system("wsl.exe");
    c.args([
        "-d",
        "BattleLab",
        "-u",
        "battlelab",
        "--cd",
        "/home/battlelab",
        "--exec",
        "/opt/battlelab/desktop",
        action,
    ]);
    c
}
fn request(action: &str) -> Result<String, ()> {
    let out = wsl(action).output().map_err(|_| ())?;
    if !out.status.success() || out.stdout.len() > 65536 {
        return Err(());
    }
    String::from_utf8(out.stdout).map_err(|_| ())
}
fn visible(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
fn verify(app: &AppHandle, purpose: &str) -> Result<(), ()> {
    visible(app);
    let handle = app
        .get_webview_window("main")
        .ok_or(())?
        .hwnd()
        .map_err(|_| ())?;
    let verifier: IUserConsentVerifierInterop =
        windows::core::factory::<UserConsentVerifier, _>().map_err(|_| ())?;
    let op: windows_future::IAsyncOperation<UserConsentVerificationResult> = unsafe {
        verifier.RequestVerificationForWindowAsync(
            windows::Win32::Foundation::HWND(handle.0),
            &purpose.into(),
        )
    }
    .map_err(|_| ())?;
    if op.join().map_err(|_| ())? != UserConsentVerificationResult::Verified {
        return Err(());
    }
    Ok(())
}
fn remote(app: &AppHandle, name: &str) -> Result<(), ()> {
    match name {
        "enable" => {
            if !message("Allow full remote control of this BattleLab runtime through the relay? A saved login will be restored.",true){return Ok(())}
            verify(app, "Turn on BattleLab remote access")?;
            request("enable")?;
        }
        "disable" => {
            if message(
                "Disconnect all viewers and turn off remote access? Your login will be kept.",
                true,
            ) {
                request("disable")?;
            }
        }
        "login" => {
            verify(app, "Show your BattleLab remote login")?;
            // The webview never receives the credentials or the returned text.
            let login = request("login")?;
            message(login.trim(), false);
        }
        "rotate" => {
            if !message(
                "Replace the access password and disconnect all viewers?",
                true,
            ) {
                return Ok(());
            }
            verify(app, "Replace the BattleLab access password")?;
            request("rotate")?;
        }
        "disconnect" => {
            request("disconnect-all")?;
        }
        _ => return Err(()),
    }
    Ok(())
}
fn local(url: &tauri::Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("https", Some("battlelab.localhost")) | ("battlelab", Some("localhost"))
    ) && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
}
#[tauri::command]
async fn desktop(window: tauri::WebviewWindow, action: String, data: String) -> Result<(), ()> {
    if window.label() != "main" || !local(&window.url().map_err(|_| ())?) {
        return Err(());
    }
    let app = window.app_handle().clone();
    if action == "frame" {
        return app.state::<State>().pipe.browser(&data).ok_or(());
    }
    if !matches!(action.as_str(), "login" | "enable" | "rotate" | "disable") {
        return Err(());
    }
    tauri::async_runtime::spawn_blocking(move || action_once(&app, &action))
        .await
        .map_err(|_| ())?
}
fn action_once(app: &AppHandle, action: &str) -> Result<(), ()> {
    let state = app.state::<State>();
    if state.changing.swap(true, Ordering::SeqCst) {
        return Err(());
    }
    let result = match action {
        "restart" => request("restart").map(|_| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.reload();
            }
        }),
        "exit" => {
            if message("Exit BattleLab and stop remote access? Running sessions in this distribution will end.",true){
                state.stopping.store(true,Ordering::SeqCst);
                if request("stop").is_ok() {
                    state.pipe.detach();
                    let ok=battlelab_platform::owned().is_ok() && system("wsl.exe").args(["--terminate","BattleLab"]).status().is_ok_and(|s|s.success());
                    if ok {app.exit(0);}
                    else {message("Windows could not confirm that the BattleLab distribution stopped.",false);app.exit(1);}
                }else{state.stopping.store(false,Ordering::SeqCst);message("Could not confirm a clean stop. Check WSL and retry.",false);}
            }
            Ok(())
        }
        _ => remote(app, action),
    };
    state.changing.store(false, Ordering::SeqCst);
    result
}
fn start_login(enabled: bool) -> bool {
    let mut cmd = system("reg.exe");
    if enabled {
        let Ok(path) = std::env::current_exe() else {
            return false;
        };
        cmd.args([
            "add",
            RUN,
            "/v",
            "BattleLab",
            "/t",
            "REG_SZ",
            "/d",
            &format!("\"{}\" --background", path.display()),
            "/f",
        ]);
    } else {
        cmd.args(["delete", RUN, "/v", "BattleLab", "/f"]);
    }
    cmd.status().is_ok_and(|s| s.success())
}
fn badge(app: &AppHandle, count: usize) -> tauri::image::Image<'static> {
    let source = app.default_window_icon().unwrap();
    let mut rgba = source.rgba().to_vec();
    let side = source.width() as usize;
    // A compact 3x5 digit (or + for ten or more) inside the status dot.
    let digits = [
        0x7b6f, 0x2492, 0x73e7, 0x73cf, 0x5bc9, 0x79cf, 0x79ef, 0x7249, 0x7bef, 0x7bcf, 0x05d0,
    ];
    for y in 0..side {
        for x in 0..side {
            let dx = (x * 100 / side) as i32 - 71;
            let dy = (y * 100 / side) as i32 - 71;
            if dx * dx + dy * dy > (if count == 0 { 14 * 14 } else { 28 * 28 }) {
                continue;
            }
            let i = (y * side + x) * 4;
            let (col, row) = ((dx + 12).div_euclid(8), (dy + 20).div_euclid(8));
            let ink = count > 0
                && (0..3).contains(&col)
                && (0..5).contains(&row)
                && digits[count.min(10)] & (1 << (14 - row * 3 - col)) != 0;
            rgba[i..i + 4].copy_from_slice(if ink {
                &[12, 22, 23, 255]
            } else {
                &[104, 238, 172, 255]
            });
        }
    }
    tauri::image::Image::new_owned(rgba, source.width(), source.height())
}
fn tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = Menu::new(app)?;
    let make = |id: &str, title: &str| -> tauri::Result<_> {
        let item = MenuItem::with_id(app, id, title, true, None::<&str>)?;
        menu.append(&item)?;
        Ok(item)
    };
    make("open", "Open BattleLab")?;
    let state = make("state", "Checking remote access…")?;
    state.set_enabled(false)?;
    let enable = make("enable", "Turn remote access on")?;
    let disable = make("disable", "Turn remote access off")?;
    let show = make("login", "Show login…")?;
    let rotate = make("rotate", "Rotate access password…")?;
    let disconnect = make("disconnect", "Disconnect all viewers")?;
    make("restart", "Restart BattleLab")?;
    make("updates", "Check for updates")?;
    let active = system("reg.exe")
        .args(["query", RUN, "/v", "BattleLab"])
        .status()
        .is_ok_and(|s| s.success());
    let startup = CheckMenuItem::with_id(
        app,
        "startup",
        "Start with Windows",
        true,
        active,
        None::<&str>,
    )?;
    menu.append(&startup)?;
    make("exit", "Exit BattleLab…")?;
    let icon=TrayIconBuilder::new().icon(app.default_window_icon().unwrap().clone()).menu(&menu).tooltip(TITLE)
        .on_menu_event(move|app,event|{
            let cmd=event.id().as_ref().to_string();
            let app=app.clone();
            let startup=startup.clone();
            thread::spawn(move||match cmd.as_str(){
                "open"=>visible(&app),
                "startup"=>if let Ok(on)=startup.is_checked(){if !start_login(on){let _=startup.set_checked(!on);message("Could not change sign-in settings.",false);}},
                "updates"=>crate::update::run(&app),
                _=>if action_once(&app,&cmd).is_err(){message("Action did not complete. Check Windows Hello and the BattleLab runtime.",false);}
            });
        }).build(app)?;
    let app = app.clone();
    thread::spawn(move || {
        while !app.state::<State>().stopping.load(Ordering::SeqCst) {
            let info = request("status")
                .ok()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
            let mut caption = "Runtime unavailable".to_string();
            let mut on = false;
            let mut count = 0;
            if let Some(ref x) = info {
                on = x["configured"] == true;
                count = x["viewers"].as_array().map(Vec::len).unwrap_or(0);
                caption = if x["online"] == true {
                    format!("Relay online · {count} connected")
                } else if on {
                    "Relay offline".into()
                } else {
                    "Remote access off".into()
                };
            }
            let _ = state.set_text(&caption);
            let image = if info.is_some() {
                badge(&app, count)
            } else {
                app.default_window_icon().unwrap().clone()
            };
            let _ = icon.set_icon(Some(image));
            let _ = icon.set_tooltip(Some(format!("BattleLab · {caption}")));
            let _ = enable.set_enabled(info.is_some() && !on);
            for item in [&disable, &show, &rotate] {
                let _ = item.set_enabled(on);
            }
            let _ = disconnect.set_enabled(count > 0);
            thread::sleep(Duration::from_secs(8));
        }
    });
    Ok(())
}
fn attach(pipe: &Pipe) -> std::io::Result<std::process::Child> {
    let mut child = wsl("bridge")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    pipe.attach(child.stdin.take().unwrap());
    Ok(child)
}
pub fn run() {
    if std::env::args().nth(1).as_deref() == Some("--uninstall-runtime") {
        std::process::exit(if battlelab_platform::uninstall() {
            0
        } else {
            1
        });
    }
    if let Err(error) = battlelab_platform::owned() {
        message(&error, false);
        return;
    }
    unsafe {
        let mutex = CreateMutexW(
            std::ptr::null(),
            0,
            wide("Local\\BattleLabDesktop").as_ptr(),
        );
        if mutex.is_null() {
            return;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let window = FindWindowW(std::ptr::null(), wide(TITLE).as_ptr());
            if !window.is_null() {
                ShowWindow(window, SW_RESTORE);
                SetForegroundWindow(window);
            }
            return;
        }
    }
    let pipe = Arc::new(Pipe::default());
    let channel = pipe.clone();
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(State {
            pipe: pipe.clone(),
            stopping: AtomicBool::new(false),
            changing: AtomicBool::new(false),
        })
        .invoke_handler(tauri::generate_handler![desktop])
        .register_asynchronous_uri_scheme_protocol("battlelab", move |ctx, req, responder| {
            if ctx.webview_label() != "main" {
                responder.respond(pipe::error(403));
                return;
            }
            channel.respond(req, responder);
        })
        .setup(move |app| {
            let mut child = attach(&pipe)?;
            let apph = app.handle().clone();
            thread::spawn(move || loop {
                let _ = pipe.pump(&apph, child.stdout.take().unwrap());
                pipe.detach();
                let _ = child.wait();
                if apph.state::<State>().stopping.load(Ordering::SeqCst) {
                    break;
                }
                thread::sleep(Duration::from_secs(4));
                if apph.state::<State>().stopping.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(next) = attach(&pipe) else { break };
                child = next;
                if let Some(w) = apph.get_webview_window("main") {
                    let _ = w.reload();
                }
            });
            let window = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::CustomProtocol("battlelab://localhost/".parse()?),
            )
            .title(TITLE)
            .use_https_scheme(true)
            .inner_size(1280., 820.)
            .min_inner_size(850., 600.)
            .visible(!std::env::args().any(|a| a == "--background"))
            .initialization_script(include_str!("../../build/bridge.js"))
            .on_navigation(local)
            .on_new_window(|url, _| {
                // A vendor's sign-in and every other outside link open in the user's browser. This
                // window itself never leaves BattleLab and never gains a second one.
                if external(url.as_str()) {
                    let _ = system("rundll32.exe")
                        .args(["url.dll,FileProtocolHandler", url.as_str()])
                        .spawn();
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .build()?;
            tray(app.handle())?;
            let hide = window.clone();
            let hint = app.path().app_local_data_dir()?.join("close-hint");
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = hide.hide();
                    if !hint.exists() {
                        let _ = std::fs::create_dir_all(hint.parent().unwrap());
                        if std::fs::File::create_new(&hint).is_ok() {
                            thread::spawn(|| { message("BattleLab is still running in the system tray. Use Exit BattleLab there to stop it.",false); });
                        }
                    }
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!());
    if result.is_err() {
        message(
            "BattleLab could not start. Check WSL2 and the Microsoft WebView2 Runtime.",
            false,
        );
    }
}
