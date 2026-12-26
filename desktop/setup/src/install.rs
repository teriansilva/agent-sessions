use crate::payload;
use crate::phase::{self, Done, CANCEL, COMMIT, DEPLOY, IDLE, PHASE, READY, UNHEALTHY};
use battlelab_platform::{distro, home, owned, remove, system, wsl};
use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::Ordering::SeqCst;
use std::sync::Mutex;
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

static HOLD: Mutex<Option<Child>> = Mutex::new(None);
/// Keep one process attached to the runtime while setup is open. WSL stops a distribution
/// that nothing is attached to, and the server with it, so a relay check after a pause on
/// the remote step would find no server. The runtime's side reads the pipe and ends when
/// it closes, which also covers a setup that dies.
fn hold() {
    use std::os::windows::process::CommandExt;
    let mut slot = HOLD.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        *slot = wsl("hold")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x08000000)
            .spawn()
            .ok();
    }
}
/// Let the runtime go. The app attaches its own bridge when it starts.
pub fn release() {
    let held = HOLD.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(mut child) = held {
        drop(child.stdin.take());
        let _ = child.kill();
        let _ = child.wait();
    }
}
#[derive(Clone, Copy)]
pub enum Channel {
    Stable,
    Main,
}
impl Channel {
    /// Only these two fixed verbs reach the runtime. Anything else reads as stable.
    pub fn parse(name: Option<&str>) -> Self {
        if name == Some("main") {
            Self::Main
        } else {
            Self::Stable
        }
    }
    fn verb(self) -> &'static str {
        match self {
            Self::Stable => "channel-stable",
            Self::Main => "channel-main",
        }
    }
}
fn checkpoint() -> Result<(), String> {
    if PHASE.load(SeqCst) == CANCEL {
        Err("Deployment cancelled. No installation was committed.".into())
    } else {
        Ok(())
    }
}
pub fn exe() -> PathBuf {
    home().join(r"App\BattleLab.exe")
}
fn ps(script: &str) -> Command {
    let mut c = system(r"WindowsPowerShell\v1.0\powershell.exe");
    c.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        script,
    ]);
    c
}
fn success(c: &mut Command) -> bool {
    c.status().is_ok_and(|s| s.success())
}
fn prerequisites() -> Result<(), String> {
    if !success(&mut ps(
        r#"$ErrorActionPreference='Stop'; if ((Get-CimInstance Win32_ComputerSystem).HypervisorPresent -or (Get-CimInstance Win32_Processor | Where-Object VirtualizationFirmwareEnabled)) {exit 0}; exit 1"#,
    )) {
        return Err("Windows could not confirm hardware virtualization. Enable Intel VT-x or AMD SVM in UEFI, or enable nested virtualization on the VM host. Restart Windows and retry.".into());
    }
    if success(system("wsl.exe").arg("--version")) {
        return Ok(());
    }
    if !battlelab_platform::message("BattleLab needs WSL2. Allow Windows to install WSL without a distribution? Windows may ask for a restart. The Windows feature stays installed if you cancel.", true){
        return Err("WSL installation cancelled.".into())
    }
    let code=ps(r#"$ErrorActionPreference='Stop'; $p=Start-Process -FilePath ($env:SystemRoot+'\System32\wsl.exe') -ArgumentList '--install','--no-distribution' -Verb RunAs -Wait -PassThru;exit $p.ExitCode"#).status().ok().and_then(|v|v.code());
    if !matches!(code, Some(0 | 3010)) {
        return Err("Windows could not install WSL2. Check Windows Update and your administrator permissions.".into());
    }
    if code == Some(3010) || !success(system("wsl.exe").arg("--version")) {
        let path = std::env::current_exe().map_err(|_| "Setup location unavailable.")?;
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER)
            .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\RunOnce")
            .map_err(|_| "Restart Windows and open setup again.")?;
        key.set_value(
            "BattleLabSetup",
            &format!("\"{}\" --resume", path.display()),
        )
        .map_err(|_| "Restart Windows and open setup again.")?;
        return Err("Restart Windows. Setup will resume when you next sign in. Keep this installer in its current location.".into());
    }
    Ok(())
}
const TOO_OLD: &str = "WSL on this PC is too old to contain agents. Open PowerShell as administrator, run wsl --update, restart Windows and run setup again.";
/// Ask the new runtime whether agents can be contained here, before anything is provisioned
/// and before setup reports the runtime ready. Status 3 is its answer for a WSL without
/// unified cgroup v2. Offer the update once, then ask again. Any other answer is left to
/// `prepare`, which repeats the check.
fn containment() -> Result<(), String> {
    let ask = || wsl("preflight").status().ok().and_then(|s| s.code());
    if ask() != Some(3) {
        return Ok(());
    }
    if PHASE.load(SeqCst) != CANCEL && update_wsl() && ask() != Some(3) {
        return Ok(());
    }
    Err(TOO_OLD.into())
}
/// Ask first. The update runs elevated through Windows' own prompt and restarts WSL,
/// which stops every running Linux distribution of this user. True when WSL was updated.
fn update_wsl() -> bool {
    if !battlelab_platform::message("WSL on this PC is too old to contain agents. Update WSL now? Windows asks for administrator permission. The update restarts WSL and stops every Linux distribution that is running.", true) {
        return false;
    }
    let code = ps(r#"$ErrorActionPreference='Stop'; $p=Start-Process -FilePath ($env:SystemRoot+'\System32\wsl.exe') -ArgumentList '--update' -Verb RunAs -Wait -PassThru;exit $p.ExitCode"#).status().ok().and_then(|v| v.code());
    // The new version only applies to a fresh WSL virtual machine.
    code == Some(0) && success(system("wsl.exe").arg("--shutdown"))
}
struct Stage(PathBuf);
impl Drop for Stage {
    fn drop(&mut self) {
        for file in [payload::APP, payload::IMAGE] {
            let _ = fs::remove_file(self.0.join(file));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
/// `channel` is the release channel a fresh runtime follows. A repair keeps its own.
/// After an unconfirmed repair this only repeats the health check.
pub fn install(progress: impl Fn(u8), channel: Channel) -> Result<Done, String> {
    let healthy = || success(&mut wsl("prepare"));
    if let Some(done) = phase::recheck(&PHASE, healthy) {
        if done == Done::Repaired {
            hold();
        }
        return Ok(done);
    }
    PHASE
        .compare_exchange(IDLE, DEPLOY, SeqCst, SeqCst)
        .map_err(|_| "Setup is busy.")?;
    let mut fresh = None;
    let result = (|| -> Result<Done, String> {
        progress(0);
        let repair = distro()?.is_some();
        if repair {
            owned()?;
        }
        if !repair && (home().join("Distro").exists() || home().join("runtime.id").exists()) {
            return Err("Unrecognised runtime data exists. The directory was left alone.".into());
        }
        prerequisites()?;
        checkpoint()?;
        let dest = home().join(format!("Setup-{}", std::process::id()));
        fs::create_dir_all(home())
            .and_then(|_| fs::create_dir(&dest))
            .map_err(|_| "Cannot create the staging directory.")?;
        let stage = Stage(dest);
        payload::unpack(&stage.0)
            .map_err(|_| "The setup package is incomplete or damaged. Download it again.")?;
        checkpoint()?;
        if !repair {
            if distro()?.is_some() {
                return Err("A distribution appeared while setup was running.".into());
            }
            if !success(
                system("wsl.exe")
                    .args(["--import", "BattleLab"])
                    .arg(home().join("Distro"))
                    .arg(stage.0.join(payload::IMAGE))
                    .args(["--version", "2"]),
            ) {
                return Err("WSL could not import the runtime. Check free disk space, Virtual Machine Platform and virtualization, then restart Windows.".into());
            }
            let id = distro()?.ok_or("WSL could not confirm the new runtime.")?;
            fresh = Some(id.clone());
            fs::write(home().join("runtime.id"), id).map_err(|_| "Could not record ownership.")?;
        }
        checkpoint()?;
        if !repair {
            containment()?;
            checkpoint()?;
        }
        progress(1);
        // Keep a repair read-only until commit. Never reimport an existing distribution.
        if !repair {
            let code = wsl("prepare").status().ok().and_then(|s| s.code());
            if code != Some(0) {
                if code == Some(3) {
                    return Err(TOO_OLD.into());
                }
                let status = code.map_or_else(|| "unavailable".to_owned(), |v| v.to_string());
                let reason = format!("BattleLab could not start in WSL (status {status}). Check systemd and the offline package installation.");
                if PHASE.load(SeqCst) != CANCEL {
                    battlelab_platform::message(&format!("{reason}\n\nFor diagnostics, check the battlelab-provision service in the new BattleLab distribution. Choose OK to roll back this installation."),false);
                }
                return Err(reason);
            }
        }
        checkpoint()?;
        if !repair && !success(&mut wsl(channel.verb())) {
            return Err("The update channel could not be saved.".into());
        }
        progress(2);
        owned()?;
        if !repair && !success(&mut wsl("status")) {
            return Err("The relay controller failed its local check.".into());
        }
        PHASE
            .compare_exchange(DEPLOY, COMMIT, SeqCst, SeqCst)
            .map_err(|_| "Setup cancelled.")?;
        progress(3);
        use std::os::windows::process::CommandExt;
        let mut installer = Command::new(stage.0.join(payload::APP));
        if !success(installer.creation_flags(0x08000000).arg("/S")) || !exe().is_file() {
            return Err("App installation failed. Exit BattleLab from the tray and retry.".into());
        }
        let done = if repair {
            phase::confirm(&PHASE, healthy)
        } else {
            PHASE.store(READY, SeqCst);
            Done::Fresh
        };
        if done != Done::Unhealthy {
            hold();
        }
        Ok(done)
    })();
    if !matches!(PHASE.load(SeqCst), READY | UNHEALTHY) {
        let rollback = fresh.as_deref().map(remove).transpose();
        PHASE.store(IDLE, SeqCst);
        rollback?;
    }
    result
}
pub fn run(action: &str) -> Result<String, String> {
    if PHASE.load(SeqCst) != READY {
        return Err("Finish deployment first.".into());
    }
    owned()?;
    let out = wsl(action).output().map_err(|_| "WSL did not respond.")?;
    if !out.status.success() || out.stdout.len() > 65536 {
        return Err("The runtime could not complete this action.".into());
    }
    String::from_utf8(out.stdout).map_err(|_| "Unexpected response from the runtime.".into())
}
pub fn finish(startup: bool, shortcut: bool, open: bool) -> Result<(), String> {
    owned()?;
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run")
        .map_err(|_| "Could not update sign-in settings.")?;
    if startup {
        key.set_value(
            "BattleLab",
            &format!("\"{}\" --background", exe().display()),
        )
        .map_err(|_| "Cannot enable sign-in launch.")?;
    } else if let Err(e) = key.delete_value("BattleLab") {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err("Cannot turn off sign-in launch.".into());
        }
    }
    if shortcut
        && !success(&mut ps(
            r#"$ErrorActionPreference='Stop';$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop')+'\BattleLab.lnk'); $s.TargetPath=$env:LOCALAPPDATA+'\BattleLab\App\BattleLab.exe'; $s.Save()"#,
        ))
    {
        return Err("Desktop shortcut could not be created.".into());
    }
    if open {
        Command::new(exe())
            .spawn()
            .map_err(|_| "Open BattleLab from the Start menu.")?;
    } else {
        Command::new(exe())
            .arg("--background")
            .spawn()
            .map_err(|_| "Cannot start the tray.")?;
    }
    Ok(())
}
