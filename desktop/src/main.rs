//! The Gome Remote desktop app: a thin window on the gateway's own web page. The only local
//! page is ui/setup.html, where the user types the server address.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod address;
mod app;
mod bridge;
mod clipboard;
mod files;
#[cfg(windows)]
mod hook;
#[cfg_attr(not(windows), allow(dead_code))]
mod keys;
mod menu;
mod size;
mod smoke;
mod tailnet;
mod updater;

fn main() {
    app::run(std::env::args().any(|arg| arg == "--smoke-test"));
}
