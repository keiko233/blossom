//! Loopback-only `browser_direct` bridge for `server-agent local-bridge`.
//!
//! Runs on an admin workstation and relays an in-browser (WASM) SSH client's
//! bytes to an SSH target the control plane explicitly signed a ticket for.
//! The bridge never terminates SSH, never sees keys, and has no dependency on
//! any proxy agent or gateway crate.

mod bridge;
mod config;
mod ticket;

pub use bridge::{BRIDGE_PATH, run};
pub use config::LocalBridgeArgs;
pub use ticket::TICKET_AUDIENCE;
