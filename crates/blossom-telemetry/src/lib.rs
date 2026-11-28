//! Host resource, cgroup, listener, and interface telemetry collection.

#[cfg(target_os = "linux")]
mod linux;
mod ports;
mod sampler;
mod types;

#[cfg(target_os = "linux")]
pub use linux::Linux;
pub use ports::LinuxRead;
pub use sampler::{inspect, sample};
pub use types::{Interface, Listener, Sample, Snapshot, Usage};
