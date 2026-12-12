fn main() {
    // Load the Windows application manifest required by
    // tauri-plugin-window-controls: its native caption controls are layered
    // Win32 child windows, which need the executable to declare Windows 8+
    // compatibility and Common Controls v6 (see windows-app-manifest.xml).
    // Android / non-Windows builds keep the plain tauri_build::build() path.
    //
    // Known limitation (kept deliberately): `#[cfg(windows)]` below is the
    // **host** predicate, not the target. Every configuration this project
    // builds is native (Windows, Android on Windows/Linux, Linux), so host and
    // target agree. A Windows **cross**-build for a non-Windows target would
    // wrongly attach a Windows manifest — switching to
    // `#[cfg(target_os = "windows")]` would fix it, but nothing exercises that
    // path (no cross target in CI), so the change could not be validated here.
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
