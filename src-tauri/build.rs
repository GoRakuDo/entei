fn main() {
    embed_freenet_timeline_contract();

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

/// Copy the built timeline contract WASM into `OUT_DIR` and declare the cfg that
/// makes `freenet_node.rs` embed it.
///
/// The app PUTs this contract into its own embedded Freenet node at startup, so
/// the node always hosts the timeline key the web layer dials (docs
/// `FREENET_SOCIAL_TIMELINE.md` §8). The artifact is committed at
/// `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm` — a contract
/// key is the hash of these bytes, so the binary and the key in
/// `apps/web/src/features/timeline/freenet-timeline.ts` must be replaced
/// together. `README.md` in that directory has the rebuild steps.
///
/// A missing artifact is NOT a build failure: the app must still build and run
/// offline (the timeline degrades to its local-only behaviour). The cfg is left
/// unset and `freenet_node.rs` reports the reason to the trace journal at
/// startup instead of embedding a contract that is not there.
fn embed_freenet_timeline_contract() {
    let manifest_dir = std::path::PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is always set"),
    );
    let source = manifest_dir
        .join("..")
        .join("crates")
        .join("entei-freenet-contract")
        .join("wasm")
        .join("entei_freenet_contract.wasm");
    println!("cargo::rerun-if-changed={}", source.display());
    println!("cargo::rustc-check-cfg=cfg(entei_freenet_contract_wasm)");

    if !source.is_file() {
        println!(
            "cargo::warning=freenet timeline contract WASM not found at {}; the app will run without hosting it",
            source.display()
        );
        return;
    }

    let out_dir = std::path::PathBuf::from(
        std::env::var("OUT_DIR").expect("OUT_DIR is set for build scripts"),
    );
    let target = out_dir.join("entei_freenet_contract.wasm");
    std::fs::copy(&source, &target).unwrap_or_else(|error| {
        panic!(
            "failed to copy {} to {}: {error}",
            source.display(),
            target.display()
        )
    });
    println!("cargo::rustc-cfg=entei_freenet_contract_wasm");
}
