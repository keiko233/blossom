//! Sing-box connection stats client, per-user traffic accounting, durable
//! outbox, and native restart-safe metering.

mod accountant;
mod checkpoint;
mod filter;
mod host_traffic;
mod import;
mod meter;
mod native;
mod stats;
mod store;
mod traffic;
mod worker;

#[cfg(test)]
mod metering_tests;
#[cfg(test)]
mod worker_tests;

pub use accountant::{
    AccountantState, ConnectionAccountant, ConnectionEventType, TrackedConnection,
};
pub use checkpoint::InstanceKey;
pub use filter::{InboundClassification, InboundKind};
#[cfg(target_os = "linux")]
pub use host_traffic::LinuxHostProbe;
pub use host_traffic::{
    HostCheckpoint, HostInterfaceDelta, HostProbe, HostProbeError, HostReportSink, HostSendOutcome,
    HostTrafficBatch, HostTrafficCollector, HostTrafficError, SystemHostProbe,
    UnsupportedHostProbe, new_host_report_id, supported as host_traffic_supported,
};
pub use import::LegacyImport;
pub use meter::{
    BaselineReason, Commit, DeferredReason, Expired, ImportError, Recovery, RuntimeMeter,
    UnobservableWindow,
};
pub use native::NativeMetering;
pub use stats::{
    CLOSED_HISTORY_LIMIT, CONNECTION_INBOUND_FIELD, Connection, ConnectionEvent, ConnectionEvents,
    PINNED_STATS_VERSION, STATS_MIN_VERSION, StatsClient, SubscribeConnectionsRequest,
};
pub use store::{CheckpointStore, Damage, StoreError};
pub use traffic::{
    BATCH_FORMAT_VERSION, Batch, BatchEntry, MAX_ENTRIES_PER_REPORT, ReportSink, SendOutcome,
    TrafficReporter, create_private_dir, drain_entries, new_report_id, read_batch, write_atomic,
};
pub use worker::{
    ApplyOutcome, MeteringConfig, MeteringState, MeteringWorker, StatsEndpoint, TonicEventSource,
};
