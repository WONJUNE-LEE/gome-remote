fn main() {
    // Declaring the app's command makes it permission-gated: only a capability that grants
    // allow-desktop-call lets a page call it (capabilities/setup.json for the local page,
    // and one added at run time for the gateway's origin).
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(&["desktop_call"]));
    // tauri-build embeds the Windows manifest in the app only. Test programs need it too:
    // without Common Controls 6 they do not start (STATUS_ENTRYPOINT_NOT_FOUND). So the
    // linker embeds it into every program instead.
    let msvc = std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    let attributes = if msvc {
        attributes.windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest())
    } else {
        attributes
    };
    tauri_build::try_build(attributes).expect("tauri-build failed");
    if msvc {
        let manifest = std::env::current_dir()
            .expect("current directory")
            .join("windows.manifest");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }
}
