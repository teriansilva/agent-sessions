#![cfg_attr(windows, windows_subsystem = "windows")]
#[cfg(windows)]
mod host;
#[cfg(windows)]
mod pipe;
#[cfg(windows)]
mod update;
#[cfg(any(test, windows))]
mod wire;
#[cfg(windows)]
fn main() {
    host::run()
}
#[cfg(not(windows))]
fn main() {
    eprintln!("The BattleLab desktop host requires Windows.")
}
