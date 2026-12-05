//! Session-independent host NIC traffic collection (`host-traffic-v1`).
//!
//! A [`HostTrafficCollector`] samples `/proc/net/dev`, classifies the
//! interfaces the same way on every platform, turns raw kernel counters into
//! deltas against a durable checkpoint, and seals each observation as an
//! immutable [`HostTrafficBatch`] in a bounded on-disk queue before advancing
//! the checkpoint. Delivery is left to a later session bridge through
//! [`HostReportSink`]; this module never depends on the WebSocket crates.
//!
//! The collection rules are authoritative in `host-traffic-v1`:
//! loopback and container/virtual plumbing is never reported, an interface is
//! default-physical when it has a device link or is the default route's
//! interface, and a small set of names is never default-physical. Batches are
//! capped at [`MAX_REPORT_INTERFACES`] and sorted by
//! `(isDefaultPhysical desc, name asc)`. Counters are only ever logged at
//! debug level; warnings never pair an interface name with a counter value.

mod checkpoint;
mod classify;
mod collector;
mod proc;
mod queue;

#[cfg(test)]
mod checkpoint_tests;
#[cfg(test)]
mod classify_tests;
#[cfg(test)]
mod collector_tests;
#[cfg(test)]
mod proc_tests;
#[cfg(test)]
mod queue_tests;

pub use checkpoint::HostCheckpoint;
#[cfg(target_os = "linux")]
pub use classify::LinuxHostProbe;
pub use classify::{HostProbe, UnsupportedHostProbe};
pub use collector::{HostTrafficCollector, HostTrafficError};
pub use proc::HostProbeError;
pub use queue::{
    HostInterfaceDelta, HostReportSink, HostSendOutcome, HostTrafficBatch, new_host_report_id,
};

#[cfg(target_os = "linux")]
pub type SystemHostProbe = LinuxHostProbe;
#[cfg(not(target_os = "linux"))]
pub type SystemHostProbe = UnsupportedHostProbe;

/// Whether this build can collect host NIC counters at all. Windows and macOS
/// builds compile but never advertise the capability.
#[must_use]
pub fn supported() -> bool {
    cfg!(target_os = "linux")
}
