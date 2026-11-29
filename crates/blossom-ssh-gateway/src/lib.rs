//! Browser-facing SSH gateway for `server-agent gateway`.
//!
//! The gateway is a third principal next to admin server functions and
//! per-server agents. It verifies control-plane-signed single-use tickets,
//! dials SSH targets through an anti-SSRF resolver, authenticates with
//! short-lived CA certificates or control-plane remote signing (no long-term
//! private key ever enters this process), pins host keys, and relays PTY and
//! exec channels over WebSocket with periodic authority rechecks.
//!
//! This crate deliberately has no dependency on the proxy agent crates
//! (`blossom-process`, `blossom-config`, `blossom-metering`, `blossom-oauth`,
//! `blossom-service`, `blossom-ws-v2`) and never wires agent self-update.

mod config;
mod control_plane;
mod server;
mod ssh_client;
mod ssrf;
mod ticket;

pub use config::GatewayArgs;
pub use server::{RECHECK_INTERVAL, RECHECK_TIMEOUT, SESSION_PATH, run};
pub use ssh_client::{
    Authenticator, CertificateIssuer, ConnectOptions, ExecLimits, ExecOutput, HostKeyPins, PtySize,
    RemoteSigner, SessionBinding, SignRequest, SignerError, SshError, SshSession, connect,
};
