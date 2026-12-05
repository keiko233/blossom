//! Collection orchestration: probe, classify, compute deltas, seal, checkpoint.

use std::fmt;
use std::io;
use std::path::PathBuf;
use std::sync::Mutex;

use chrono::{DateTime, Utc};
use tracing::{error, warn};

use super::SystemHostProbe;
use super::checkpoint::{HostCheckpoint, HostCheckpointStore, compute_deltas};
use super::classify::{HostProbe, classify_interfaces};
use super::proc::{HostProbeError, parse_net_dev, parse_route};
use super::queue::{
    HostReportSink, HostSendOutcome, HostTrafficBatch, HostTrafficQueue, MAX_REPORT_INTERFACES,
    new_host_report_id,
};

/// Cap on deliveries per opportunistic flush, mirroring the per-user traffic
/// reporter so one long queue cannot monopolize a session task.
const MAX_SENDS_PER_FLUSH: usize = 20;

/// Errors that make one collection or queue write fail. Probe failures leave
/// the previous checkpoint in place, so the next successful delta covers the
/// whole gap.
#[derive(Debug)]
pub enum HostTrafficError {
    Probe(HostProbeError),
    Queue(io::Error),
    Checkpoint(io::Error),
    Poisoned,
}

impl fmt::Display for HostTrafficError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Probe(error) => error.fmt(formatter),
            Self::Queue(error) => write!(formatter, "cannot persist host traffic batch: {error}"),
            Self::Checkpoint(error) => {
                write!(formatter, "cannot persist host traffic checkpoint: {error}")
            }
            Self::Poisoned => formatter.write_str("host traffic queue lock is poisoned"),
        }
    }
}

impl std::error::Error for HostTrafficError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Probe(error) => Some(error),
            Self::Queue(error) | Self::Checkpoint(error) => Some(error),
            Self::Poisoned => None,
        }
    }
}

impl From<HostProbeError> for HostTrafficError {
    fn from(error: HostProbeError) -> Self {
        Self::Probe(error)
    }
}

/// Session-independent host NIC traffic collector.
///
/// The collector owns the checkpoint and the sealed-batch queue. Collection is
/// synchronous because every step is local procfs/sysfs and durable file I/O;
/// callers run it on a blocking thread. Delivery is asynchronous through
/// [`HostReportSink`].
pub struct HostTrafficCollector<P: HostProbe = SystemHostProbe> {
    probe: P,
    checkpoint_store: HostCheckpointStore,
    checkpoint: Option<HostCheckpoint>,
    queue: Mutex<HostTrafficQueue>,
    last_collection: Option<DateTime<Utc>>,
}

impl HostTrafficCollector<SystemHostProbe> {
    /// Opens the collector under the agent state directory. A corrupt
    /// checkpoint is treated as a fresh install; a missing queue directory is
    /// empty.
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>, now: DateTime<Utc>) -> Self {
        Self::with_probe(SystemHostProbe::default(), state_dir, now)
    }
}

impl<P: HostProbe> HostTrafficCollector<P> {
    /// Builds a collector around an injected probe. Tests use this to drive
    /// deterministic `/proc` fixtures.
    #[must_use]
    pub fn with_probe(probe: P, state_dir: impl Into<PathBuf>, now: DateTime<Utc>) -> Self {
        let state_dir = state_dir.into();
        let checkpoint = HostCheckpointStore::new(&state_dir).load();
        let queue = HostTrafficQueue::open(&state_dir, now);
        Self {
            probe,
            checkpoint_store: HostCheckpointStore::new(&state_dir),
            checkpoint,
            queue: Mutex::new(queue),
            last_collection: None,
        }
    }

    /// Samples the host once.
    ///
    /// Ordering is critical: the sealed batch is durably written to the queue
    /// before the checkpoint advances. If the process dies between the two,
    /// the batch is still resent with the same id (the ledger dedupes it),
    /// while a checkpoint-first crash would lose that interval entirely.
    pub fn collect(
        &mut self,
        now: DateTime<Utc>,
    ) -> Result<Option<HostTrafficBatch>, HostTrafficError> {
        if !P::supported() {
            return Ok(None);
        }
        {
            // Expire sealed batches even when the probe fails, so an offline
            // host cannot accumulate reports past the ledger retention.
            let mut queue = self.lock_queue()?;
            queue.expire(now);
        }
        let boot_id = self.probe.read_boot_id()?;
        let net_dev = self.probe.read_net_dev()?;
        let route = self.probe.read_route()?;

        let parsed = parse_net_dev(&net_dev);
        if parsed.skipped_lines > 0 {
            warn!(
                skipped_lines = parsed.skipped_lines,
                "skipped malformed /proc/net/dev line(s)"
            );
        }
        let parsed_route = parse_route(&route);
        if parsed_route.skipped_lines > 0 {
            warn!(
                skipped_lines = parsed_route.skipped_lines,
                "skipped malformed /proc/net/route row(s)"
            );
        }
        let classified = classify_interfaces(
            parsed.interfaces,
            parsed_route.interface.as_deref(),
            |name| self.probe.has_device_link(name),
        );
        if classified.skipped_invalid > 0 {
            warn!(
                skipped_interfaces = classified.skipped_invalid,
                "skipped interfaces whose names are outside the wire grammar"
            );
        }

        let outcome = compute_deltas(self.checkpoint.as_ref(), &boot_id, &classified.interfaces);
        let window_started_at = self.last_collection.unwrap_or(now);
        let mut interfaces = outcome.deltas;
        interfaces.truncate(MAX_REPORT_INTERFACES);
        let batch = HostTrafficBatch {
            report_id: new_host_report_id(now),
            boot_id,
            window_started_at,
            window_ended_at: now,
            interfaces,
        };

        {
            let mut queue = self.lock_queue()?;
            queue.seal(&batch).map_err(HostTrafficError::Queue)?;
        }

        if let Err(error) = self.checkpoint_store.save(&outcome.next) {
            // Never leave a batch that describes an interval the checkpoint
            // will recompute: drop it so the next collection covers the whole
            // gap. A real crash before this point still leaves the sealed
            // batch queued, which is the accepted at-least-once behaviour.
            if let Ok(mut queue) = self.queue.lock()
                && let Some(path) = queue.ack_deferred(&batch.report_id)
            {
                let _ = std::fs::remove_file(path);
            }
            return Err(HostTrafficError::Checkpoint(error));
        }
        self.checkpoint = Some(outcome.next);
        self.last_collection = Some(now);
        Ok(Some(batch))
    }

    /// Drains sealed batches oldest-first until the queue is empty or a sink
    /// asks for a retry. Delivered and permanently rejected batches are
    /// released; a transient failure stops the cycle so the same id is
    /// retried later.
    pub async fn flush<S: HostReportSink>(&self, sink: &S) {
        for _ in 0..MAX_SENDS_PER_FLUSH {
            let Some(batch) = self.oldest() else {
                break;
            };
            match sink.send(&batch).await {
                HostSendOutcome::Delivered => {
                    self.release(&batch.report_id).await;
                }
                HostSendOutcome::Rejected(reason) => {
                    error!(
                        report_id = %batch.report_id,
                        "host traffic report rejected permanently: {reason}"
                    );
                    self.release(&batch.report_id).await;
                }
                HostSendOutcome::Retry(reason) => {
                    warn!(
                        report_id = %batch.report_id,
                        "host traffic report not delivered, will retry with the same id: {reason}"
                    );
                    break;
                }
            }
        }
    }

    fn lock_queue(&self) -> Result<std::sync::MutexGuard<'_, HostTrafficQueue>, HostTrafficError> {
        self.queue.lock().map_err(|_| HostTrafficError::Poisoned)
    }

    fn oldest(&self) -> Option<HostTrafficBatch> {
        match self.lock_queue() {
            Ok(queue) => queue.oldest(),
            Err(error) => {
                error!("{error}");
                None
            }
        }
    }

    async fn release(&self, report_id: &str) {
        let path = match self.queue.lock() {
            Ok(mut queue) => queue.ack_deferred(report_id),
            Err(_) => {
                error!("cannot acknowledge host traffic batch {report_id}: queue lock is poisoned");
                return;
            }
        };
        if let Some(path) = path
            && let Err(error) = tokio::fs::remove_file(&path).await
            && error.kind() != io::ErrorKind::NotFound
        {
            warn!("could not delete host traffic batch {report_id}: {error}");
        }
    }

    #[cfg(test)]
    pub(super) fn queued_batch_count(&self) -> usize {
        self.queue
            .lock()
            .map(|queue| queue.len())
            .unwrap_or_default()
    }
}
