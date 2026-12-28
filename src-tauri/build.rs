fn main() {
    // Load the Windows application manifest required by
    // tauri-plugin-window-controls: its native caption controls are layered
    // Win32 child windows, which need the executable to declare Windows 8+
    // compatibility and Common Controls v6 (see windows-app-manifest.xml).
    // Android / non-Windows targets keep the plain tauri_build::build() path.
    //
    // The predicate must be the TARGET os, not the host. In a build script
    // `#[cfg(windows)]` expands to the HOST the script runs on, so the old
    // `#[cfg(windows)]` attached the Windows manifest to an Android artifact
    // whenever Android was cross-compiled from Windows (a supported setup).
    // Cargo documents `CARGO_CFG_TARGET_OS` as the way to read the target from
    // a build script, so that is what decides here.
    //
    // The fallback keeps a Windows-only local build working even if the
    // variable were somehow absent: fall back to the HOST os, which is the
    // previous behaviour and therefore cannot break a Windows build.
    let target_os = std::env::var("CARGO_CFG_TARGET_OS")
        .unwrap_or_else(|_| std::env::consts::OS.to_string());

    if target_os == "windows" {
        let windows = tauri_build::WindowsAttributes::new()
            .app_manifest(include_str!("windows-app-manifest.xml"));
        let attributes = tauri_build::Attributes::new().windows_attributes(windows);
        tauri_build::try_build(attributes).expect("failed to run Tauri build script");
    } else {
        tauri_build::build()
    }
}
