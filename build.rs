use std::{env, fs, path::PathBuf, process::Command};

// Embeds the icon, version info and Windows manifest into the exe.
fn main() {
    println!("cargo:rerun-if-changed=assets");
    println!("cargo:rerun-if-changed=ui");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    for f in ["icon.ico", "app.manifest", "app.rc"] {
        fs::copy(PathBuf::from("assets").join(f), out.join(f)).unwrap();
    }
    let ok = Command::new("windres")
        .args(["app.rc", "-O", "coff", "-o", "app_res.o"])
        .current_dir(&out)
        .status()
        .expect("windres not found")
        .success();
    assert!(ok, "windres failed");
    println!("cargo:rustc-link-arg-bins={}", out.join("app_res.o").display());
}
