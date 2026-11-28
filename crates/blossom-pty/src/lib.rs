//! Opt-in interactive PTY sessions for the agent terminal.

mod launch;
mod manager;
mod ports;
mod session;
#[cfg(target_os = "linux")]
mod sys;

pub use launch::{
    LaunchConfig, is_runnable_file, parse_shell_path, parse_working_dir, resolve_shell,
};
pub use manager::{
    DEFAULT_IDLE_TIMEOUT, DEFAULT_MAX_SESSION, DEFAULT_MAX_SESSIONS, MAX_COLS,
    MAX_INPUT_FRAME_BYTES, MAX_ROWS, MAX_WRITE_CHUNK_BYTES, MIN_COLS, MIN_ROWS, PtyDimensions,
    PtyError, PtyEvent, PtyExit, PtyExitReason, PtyIdentity, PtyLimits, PtyManager, PtyStarted,
    Utf8Chunker, valid_session_id,
};
pub use ports::{PtyFactory, PtyProcess, SpawnedPty};
pub use session::PortablePtyFactory;
