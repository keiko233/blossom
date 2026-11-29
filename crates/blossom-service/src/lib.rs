//! Opt-in native systemd service lifecycle, durable deployment journal, and
//! signed release promotion.
//!
//! The privileged helper (control socket, promotion, boot selection, systemd)
//! is Unix-only. Other targets compile the shared journal types and an inert
//! [`NativeRuntime`] so workstation builds of `server-agent` still link.

// Off Unix nothing drives the journal state machine; its items stay compiled
// so the shared types keep one definition.
#![cfg_attr(not(unix), allow(dead_code))]

#[cfg(unix)]
mod boot;
#[cfg(unix)]
mod control;
#[cfg(unix)]
mod helper;
mod journal;
#[cfg(unix)]
mod lifecycle;
#[cfg(unix)]
mod native;
#[cfg(not(unix))]
#[path = "native_unsupported.rs"]
mod native;
mod ports;
#[cfg(unix)]
mod promote;
#[cfg(unix)]
mod store;
#[cfg(unix)]
mod systemd;

#[cfg(unix)]
pub use helper::{ServiceControlArgs, run as run_control};
pub use journal::{Generation, RuntimeInstance};
pub use native::NativeRuntime;
pub use ports::{ActiveState, InvocationId, ServiceIdentity};
