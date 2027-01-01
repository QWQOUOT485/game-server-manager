use std::{fs, path::Path};

fn main() {
    // Both offline executables embed the same window controls and GPU code.
    // Only stage these assets, never the Master's IPC bridge or business logic.
    let source = Path::new("../../../apps/desktop/src/renderer");
    let agent = Path::new("../../../apps/agent/src/renderer");
    let dist = agent.join("dist");
    fs::create_dir_all(dist.join("js/vfx")).expect("create Agent asset directory");
    for asset in [
        "window.css",
        "js/window.js",
        "js/intro.js",
        "js/vfx/palettes.js",
        "js/vfx/shaders.js",
        "js/vfx/geometry.js",
        "js/vfx/engine.js",
    ] {
        let src = source.join(asset);
        let dst = dist.join(asset);
        println!("cargo:rerun-if-changed={}", src.display());
        let bytes = fs::read(src).expect("read shared desktop asset");
        if fs::read(&dst).ok().as_ref() != Some(&bytes) {
            fs::write(dst, bytes).expect("stage Agent asset");
        }
    }
    println!("cargo:rerun-if-changed={}", agent.display());
    tauri_build::build()
}
