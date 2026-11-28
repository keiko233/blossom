//! Sing-box child process supervision and atomic agent/sing-box self-updates.

mod process;
mod update;

pub use process::{ProcessState, SingBoxManager, check_config, resolve_binary, singbox_version};
pub use update::{
    AGENT_RESTART_EXIT_CODE, StagedSingBox, StatusObserver, UpdateConfig, UpdateManager,
    UpdateState, UpdateStatus, supports_singbox_version,
};
