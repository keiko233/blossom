use std::process::Command;

fn main() {
    // Compile-time build ID. Prefer the CI/Docker-injected value (e.g. an OCI
    // revision or build arg); fall back to a short local git sha, then "local".
    let build_id = std::env::var("AGENT_BUILD_ID")
        .or_else(|_| std::env::var("BUILD_ID"))
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(local_build_id);
    println!("cargo:rustc-env=AGENT_BUILD_ID={build_id}");
    println!("cargo:rerun-if-env-changed=AGENT_BUILD_ID");
    println!("cargo:rerun-if-env-changed=BUILD_ID");
}

fn local_build_id() -> String {
    let commit = git_short_sha().unwrap_or_default();
    if commit.is_empty() {
        "local".to_string()
    } else {
        format!("local-{commit}")
    }
}

fn git_short_sha() -> Option<String> {
    let output = Command::new("git")
        .args(["rev-parse", "--short=12", "HEAD"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}
