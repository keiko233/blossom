//! Agent WebSocket protocol v2 (`blossom-agent.v2`): wire codec, connector,
//! snapshot assembler, link/session state machines, and logs/telemetry/traffic
//! session bridges.

pub mod adapter;
pub mod codec;
pub mod host_traffic;
pub mod link;
mod logs;
mod logs_jobs;
mod logs_tail;
pub mod session;
pub mod snapshot;
pub mod telemetry;
#[cfg(target_os = "linux")]
mod telemetry_linux;
mod telemetry_network;
pub mod traffic;

#[cfg(test)]
mod host_traffic_tests;
#[cfg(test)]
mod link_tests;
#[cfg(test)]
mod logs_tests;
#[cfg(test)]
mod session_tests;
#[cfg(test)]
mod telemetry_tests;
#[cfg(test)]
mod traffic_tests;
