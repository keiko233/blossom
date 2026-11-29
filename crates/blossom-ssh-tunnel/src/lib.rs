//! Opt-in `ssh-tunnel-v1` data-plane client for `jump_agent` SSH routing.
//!
//! When the control plane sends `tunnel.request` over the control session,
//! the agent opens a dedicated binary WebSocket to
//! `<AGENT_URL>/agent/tunnel/ws` with its own bearer and the request's
//! single-use `tunnelToken`, dials the target through an anti-SSRF guard
//! (single DNS resolution, IP-literal dialing, port allowlist, `SSH-2.0-`
//! identification check), and relays opaque SSH ciphertext with lossless
//! credit-based flow control. Tunnel bytes never travel on the control
//! session, and this agent never holds SSH keys for the target.
//!
//! See [`wire`] for the exact data-plane format.

mod config;
mod flow;
mod manager;
mod ssrf;
mod static_bearer;
mod tunnel;
pub mod wire;

#[cfg(test)]
mod tests;

pub use config::{
    ConfigError, DEFAULT_MAX_TUNNELS, IDLE_TIMEOUT, MAX_LIFETIME, MAX_TUNNELS_CAP, SshJumpArgs,
    TunnelConfig,
};
pub use manager::{SubmitError, TunnelManager};
pub use static_bearer::StaticBearer;
pub use tunnel::TunnelRequest;
