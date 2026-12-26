#![cfg_attr(windows, windows_subsystem = "windows")]
#[cfg(windows)]
mod install;
#[cfg(any(test, windows))]
mod payload;
#[cfg(any(test, windows))]
mod phase;
#[cfg(windows)]
mod wizard;
#[cfg(windows)]
fn main() {
    wizard::run()
}
#[cfg(not(windows))]
fn main() {
    eprintln!("Setup runs on Windows.")
}
