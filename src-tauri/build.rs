fn main() {
    // Load the Windows application manifest required by
    // tauri-plugin-window-controls: its native caption controls are layered
    // Win32 child windows, which need the executable to declare Windows 8+
    // compatibility and Common Controls v6 (see windows-app-manifest.xml).
    // Android / non-Windows builds keep the plain tauri_build::build() path.
    //
    // Known limitation (kept deliberately): `#[cfg(windows)]` below is the
    // **host** predicate, not the target. What this project actually builds
    // today is native — Windows on Windows, Android via a Linux/Termux or
    // Windows host toolchain, Linux on Linux — so host and target agree in
    // every configuration that has been tried. A **cross**-build of a
    // non-Windows target FROM Windows would wrongly attach a Windows manifest;
    // switching to `#[cfg(target_os = "windows")]` would fix that, but no
    // cross target is exercised in CI, so the change could not be validated
    // here. Cross-compiling is unsupported, not "native by definition".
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
