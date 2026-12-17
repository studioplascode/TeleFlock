//! Tauri's build steps, and for Android the speech engine's shared libraries: tf-dictation hands
//! over the pinned sherpa-onnx build (`DEP_TF_DICTATION_ENGINE_LIB_DIR`, and `…_LIBS`: each library
//! as `<name>=<sha256>`, checked against crates/tf-dictation/android-engine.sha256), which goes to
//! `target/android-dictation/jniLibs/<abi>/`, a jniLibs folder of the APK
//! (gen/android/app/build.gradle.kts). They are not linked: the app opens them at the first use
//! (docs/build.md §10.5). A copy there that isn't the pinned build is replaced, and the copy made
//! is checked again.

use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
};

use sha2::{Digest, Sha256};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        package_engine();
    }
    tauri_build::build()
}

fn package_engine() {
    let (Ok(dir), Ok(libs)) = (env::var("DEP_TF_DICTATION_ENGINE_LIB_DIR"), env::var("DEP_TF_DICTATION_ENGINE_LIBS")) else {
        panic!("teleflock: tf-dictation didn't name the speech engine's Android libraries (its `engine` feature is off?)");
    };
    let abi = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64-v8a",
        Ok("arm") => "armeabi-v7a",
        Ok("x86") => "x86",
        _ => "x86_64",
    };
    let manifest = env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let out: PathBuf = Path::new(&manifest).join("../target/android-dictation/jniLibs").join(abi);
    fs::create_dir_all(&out).unwrap_or_else(|e| panic!("teleflock: create {}: {e}", out.display()));
    for lib in libs.split_whitespace() {
        let Some((name, sha256)) = lib.split_once('=') else { panic!("teleflock: tf-dictation named a library without its sha256: {lib}") };
        let from = Path::new(&dir).join(name);
        let to = out.join(name);
        println!("cargo:rerun-if-changed={}", from.display());
        println!("cargo:rerun-if-changed={}", to.display());
        if sha256_file(&to).as_deref() != Some(sha256) {
            fs::copy(&from, &to).unwrap_or_else(|e| panic!("teleflock: copy {} to {}: {e}", from.display(), to.display()));
        }
        let got = sha256_file(&to).unwrap_or_default();
        assert!(got == sha256, "teleflock: {} has sha256 {got}, the pinned build is {sha256}", to.display());
        // Watched so a deleted copy is made again; dated back so this copy doesn't rerun the script.
        if let Ok(f) = fs::File::options().write(true).open(&to) {
            let _ = f.set_modified(std::time::UNIX_EPOCH);
        }
    }
}

fn sha256_file(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}
