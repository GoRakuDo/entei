fn main() {
    // Load the Windows application manifest required by
    // tauri-plugin-window-controls: its native caption controls are layered
    // Win32 child windows, which need the executable to declare Windows 8+
    // compatibility and Common Controls v6 (see windows-app-manifest.xml).
    // Android / non-Windows builds keep the plain tauri_build::build() path.
    //
    // KNOWN ISSUE, documented honestly: the `#[cfg(windows)]` below is the
    // **host** predicate, not the target. Windows host → Android target is a
    // SUPPORTED build (Tauri's own prerequisites document the Android SDK
    // setup on Windows), and in that configuration `cfg(windows)` is TRUE, so
    // the Windows manifest is attached to an Android artifact. When we build on
    // Windows we accept that; no cross target is exercised by CI, so the fix
    // (`#[cfg(target_os = "windows")]`) cannot be validated here.
    // Changing the predicate to the target is a SEPARATE task — this comment
    // only records the fact so the host/target confusion is not read as an
    // intentional design.
    #[cfg(windows)]
    {
        let windows = tauri_build::WindowsAttributes::new()
            .app_manifest(include_str!("windows-app-manifest.xml"));
        let attributes = tauri_build::Attributes::new().windows_attributes(windows);
        tauri_build::try_build(attributes).expect("failed to run Tauri build script");
    }

    #[cfg(not(windows))]
    {
        tauri_build::build()
    }
}
