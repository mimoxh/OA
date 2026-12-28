// macOS counterparts of the Windows shell operations.
use std::path::{Path, PathBuf};
use std::process::Command;

pub fn simplify_path(path: PathBuf) -> PathBuf {
    path
}

pub fn pick_folder(_: isize, title: &str, _: Option<&Path>) -> Option<PathBuf> {
    let result = Command::new("/usr/bin/osascript")
        .args([
            "-e",
            "on run argv",
            "-e",
            "return POSIX path of (choose folder with prompt (item 1 of argv))",
            "-e",
            "end run",
            title,
        ])
        .output()
        .ok()?;
    result
        .status
        .success()
        .then(|| PathBuf::from(String::from_utf8_lossy(&result.stdout).trim_end()))
}

pub fn open_in_explorer(path: &Path) {
    let _ = Command::new("/usr/bin/open").arg(path).spawn();
}

pub fn open_external_url(url: &str) -> Result<(), String> {
    Command::new("/usr/bin/open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn add_firewall_rule(_: u16) -> Result<(), String> {
    Err("请在 macOS 系统设置中允许传入连接".into())
}
