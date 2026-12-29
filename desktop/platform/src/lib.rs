#![cfg(windows)]
use std::{
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Command, Stdio},
};
use windows_sys::Win32::{System::Threading::CREATE_NO_WINDOW, UI::WindowsAndMessaging::*};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

pub fn home() -> PathBuf {
    PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join("BattleLab")
}
pub fn system(name: &str) -> Command {
    let mut c = Command::new(
        PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join(name),
    );
    c.creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    c
}
pub fn message(text: &str, confirm: bool) -> bool {
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<_>>();
    let flags = if confirm {
        MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2
    } else {
        MB_OK | MB_ICONINFORMATION
    };
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide(text).as_ptr(),
            wide("BattleLab Setup").as_ptr(),
            flags | MB_SETFOREGROUND,
        ) == IDYES
    }
}
pub fn wsl(action: &str) -> Command {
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
pub fn distro() -> Result<Option<String>, String> {
    let key = RegKey::predef(HKEY_CURRENT_USER);
    let list = match key.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Lxss") {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Cannot check installed distributions.".into()),
    };
    for name in list.enum_keys() {
        let id = name.map_err(|_| "Cannot read the WSL registry.")?;
        let sub = list
            .open_subkey(&id)
            .map_err(|_| "Cannot read a WSL entry.")?;
        let Ok(label) = sub.get_value::<String, _>("DistributionName") else {
            continue;
        };
        if !label.eq_ignore_ascii_case("BattleLab") {
            continue;
        }
        let base: String = sub
            .get_value("BasePath")
            .map_err(|_| "Missing WSL storage location.")?;
        let path = home().join("Distro");
        if !base
            .trim_start_matches(r"\\?\")
            .trim_end_matches('\\')
            .eq_ignore_ascii_case(&path.to_string_lossy())
            || sub.get_value::<u32, _>("Version").ok() != Some(2)
        {
            return Err("The BattleLab name is already in use by another distribution. Nothing was changed.".into());
        }
        return Ok(Some(id));
    }
    Ok(None)
}
pub fn owned() -> Result<String, String> {
    let id = distro()?.ok_or("The BattleLab runtime is missing.")?;
    if std::fs::read_to_string(home().join("runtime.id"))
        .ok()
        .as_ref()
        != Some(&id)
    {
        return Err(
            "The existing distribution does not match this installation. Its data was left alone."
                .into(),
        );
    }
    Ok(id)
}
pub fn remove(id: &str) -> Result<(), String> {
    if distro()?.as_deref() != Some(id) {
        return Err("The runtime changed. It was left alone.".into());
    }
    if !system("wsl.exe")
        .args(["--unregister", "BattleLab"])
        .status()
        .is_ok_and(|s| s.success())
    {
        return Err("Could not remove the BattleLab runtime. Check WSL.".into());
    }
    let marker = home().join("runtime.id");
    if std::fs::read_to_string(&marker).is_ok_and(|v| v == id) {
        let _ = std::fs::remove_file(marker);
    }
    Ok(())
}
pub fn uninstall() -> bool {
    let Ok(id) = owned() else { return true };
    if !message("Delete the BattleLab Linux runtime and ALL its projects, sessions and logins permanently?\n\nChoose No to keep the runtime and data for a future reinstall.", true) {
        let _=wsl("stop").status();
        return true;
    }
    if let Err(e) = remove(&id) {
        message(&e, false);
        return false;
    }
    true
}
