//! Durable bounded outbox for sealed host-traffic batches.
//!
//! Each batch is one JSON file under `<state_dir>/host_traffic_queue/`, named
//! by its report id. Files are written atomically and never mutated; a batch
//! leaves the queue only after an explicit acknowledgment. `window_ended_at`
//! is the seal timestamp produced by the collector, so listing by
//! `(window_ended_at, report_id)` is oldest-first.

use std::collections::HashSet;
use std::fmt;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use tracing::{error, warn};

use super::classify::is_valid_interface_name;
use crate::traffic::{create_private_dir, write_atomic};

/// The wire contract's per-report interface cap.
pub const MAX_REPORT_INTERFACES: usize = 64;
/// The queue holds at most this many sealed batches; older ones are dropped.
pub const MAX_HOST_QUEUE_BATCHES: usize = 1000;
/// Sealed batches older than this are never sent.
pub const MAX_HOST_QUEUE_AGE_DAYS: i64 = 7;
const MAX_REJECTED_KEPT: usize = 16;
const QUEUE_DIR: &str = "host_traffic_queue";
const REJECTED_DIR: &str = "rejected";

/// One immutable, sealed host-traffic report. The serde shape is also the
/// `host_traffic.report` wire payload, so the session bridge can reuse it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTrafficBatch {
    pub report_id: String,
    pub boot_id: String,
    pub window_started_at: DateTime<Utc>,
    pub window_ended_at: DateTime<Utc>,
    pub interfaces: Vec<HostInterfaceDelta>,
}

/// One interface's delta since the previous sealed report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInterfaceDelta {
    pub name: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub is_default_physical: bool,
}

/// What the control plane said about one delivery attempt.
#[derive(Debug)]
pub enum HostSendOutcome {
    /// `host_traffic.ack` applied or duplicate; the batch can be forgotten.
    Delivered,
    /// Validation or id conflict; retrying cannot help.
    Rejected(String),
    /// Network/session trouble; keep the batch and retry the same id.
    Retry(String),
}

/// Where a sealed host-traffic batch is delivered. The later v2 session
/// bridge implements this; the collector never depends on the transport.
pub trait HostReportSink: Sync {
    fn send(&self, batch: &HostTrafficBatch) -> impl Future<Output = HostSendOutcome> + Send;
}

/// ULID-style report id: a 48-bit millisecond timestamp followed by 80 random
/// bits, Crockford Base32 encoded into 26 characters and prefixed with `ht-`.
/// Random bits come from the standard library's per-instance OS-seeded hasher
/// (the same dependency-free pattern as the per-user traffic report ids).
#[must_use]
pub fn new_host_report_id(now: DateTime<Utc>) -> String {
    const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    let millis = u64::try_from(now.timestamp_millis()).unwrap_or_default() & ((1 << 48) - 1);
    let counter = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let mut random = [0u8; 10];
    let random_word = |salt: u64| {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u64(salt);
        hasher.write_u64(millis);
        hasher.write_u64(counter);
        hasher.write_u32(std::process::id());
        hasher.finish()
    };
    random[..8].copy_from_slice(&random_word(0x9e37_79b9_7f4a_7c15).to_be_bytes());
    random[8..].copy_from_slice(&random_word(0xbf58_476d_1ce4_e5b9).to_be_bytes()[..2]);

    let mut bytes = [0u8; 16];
    bytes[..6].copy_from_slice(&millis.to_be_bytes()[2..]);
    bytes[6..].copy_from_slice(&random);
    let mut value = u128::from_be_bytes(bytes);
    let mut encoded = [b'0'; 26];
    for slot in encoded.iter_mut().rev() {
        *slot = ALPHABET[(value & 0x1f) as usize];
        value >>= 5;
    }
    let mut id = String::with_capacity(29);
    id.push_str("ht-");
    id.extend(encoded.iter().map(|byte| char::from(*byte)));
    id
}

#[derive(Debug, Clone, Copy)]
pub(super) struct QueueLimits {
    pub(super) max_batches: usize,
    pub(super) max_age: Duration,
}

impl Default for QueueLimits {
    fn default() -> Self {
        Self {
            max_batches: MAX_HOST_QUEUE_BATCHES,
            max_age: Duration::days(MAX_HOST_QUEUE_AGE_DAYS),
        }
    }
}

/// In-memory mirror of the on-disk batch files.
pub(super) struct HostTrafficQueue {
    root: PathBuf,
    items: Vec<HostTrafficBatch>,
    limits: QueueLimits,
}

impl HostTrafficQueue {
    pub(super) fn open(state_dir: &Path, now: DateTime<Utc>) -> Self {
        Self::with_limits(state_dir, now, QueueLimits::default())
    }

    pub(super) fn with_limits(state_dir: &Path, now: DateTime<Utc>, limits: QueueLimits) -> Self {
        let mut queue = Self {
            root: state_dir.join(QUEUE_DIR),
            items: Vec::new(),
            limits,
        };
        queue.load(now);
        queue
    }

    fn file_path(&self, report_id: &str) -> PathBuf {
        self.root.join(format!("{report_id}.json"))
    }

    fn sort(&mut self) {
        self.items.sort_by(|left, right| {
            left.window_ended_at
                .cmp(&right.window_ended_at)
                .then_with(|| left.report_id.cmp(&right.report_id))
        });
    }

    fn load(&mut self, now: DateTime<Utc>) {
        let read = match fs::read_dir(&self.root) {
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return,
            Err(error) => {
                error!(
                    "cannot read host traffic queue in {}: {error}",
                    self.root.display()
                );
                return;
            }
        };
        let mut paths: Vec<PathBuf> = read.filter_map(|entry| Some(entry.ok()?.path())).collect();
        paths.sort();
        for path in paths {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("");
            if name.ends_with(".tmp") {
                // An interrupted atomic write; the batch was never enqueued.
                let _ = fs::remove_file(&path);
                continue;
            }
            if !name.ends_with(".json") {
                continue;
            }
            match read_host_batch(&path) {
                Ok(batch) => self.items.push(batch),
                Err(reason) => {
                    warn!("quarantining unreadable host traffic batch {name}: {reason}");
                    self.quarantine(&path, name);
                }
            }
        }
        self.sort();
        self.expire(now);
        self.trim();
        if !self.items.is_empty() {
            tracing::info!(
                "recovered {} sealed host traffic batch(es) from {}",
                self.items.len(),
                self.root.display()
            );
        }
    }

    /// Durably writes the batch before adding it to the in-memory queue. A
    /// failed write leaves no queue entry, so the caller can retry and let the
    /// next delta cover the whole interval.
    pub(super) fn seal(&mut self, batch: &HostTrafficBatch) -> io::Result<()> {
        validate_batch(batch).map_err(io::Error::other)?;
        create_private_dir(&self.root)?;
        let bytes = serde_json::to_vec(batch).map_err(io::Error::other)?;
        write_atomic(&self.root, &format!("{}.json", batch.report_id), &bytes)?;
        self.items.push(batch.clone());
        self.sort();
        self.expire(batch.window_ended_at);
        self.trim();
        Ok(())
    }

    pub(super) fn oldest(&self) -> Option<HostTrafficBatch> {
        self.items.first().cloned()
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.items.len()
    }

    #[cfg(test)]
    pub(super) fn batch_ids(&self) -> Vec<String> {
        self.items
            .iter()
            .map(|batch| batch.report_id.clone())
            .collect()
    }

    /// Removes the batch from the in-memory queue and returns its file path
    /// for the caller to delete. Used by the async flusher so no blocking file
    /// deletion runs on a Tokio worker.
    pub(super) fn ack_deferred(&mut self, report_id: &str) -> Option<PathBuf> {
        let index = self
            .items
            .iter()
            .position(|batch| batch.report_id == report_id)?;
        let batch = self.items.remove(index);
        Some(self.file_path(&batch.report_id))
    }

    /// Synchronous acknowledgment helper used by tests and synchronous callers.
    pub(super) fn ack(&mut self, report_id: &str) {
        if let Some(path) = self.ack_deferred(report_id) {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => warn!("could not delete host traffic batch {report_id}: {error}"),
            }
        }
    }

    pub(super) fn expire(&mut self, now: DateTime<Utc>) {
        let expired: Vec<String> = self
            .items
            .iter()
            .filter(|batch| now - batch.window_ended_at > self.limits.max_age)
            .map(|batch| batch.report_id.clone())
            .collect();
        for report_id in expired {
            warn!(
                "discarding host traffic batch {report_id} older than {} days",
                self.limits.max_age.num_days()
            );
            self.ack(&report_id);
        }
    }

    fn trim(&mut self) {
        while self.items.len() > self.limits.max_batches {
            let oldest = self.items.remove(0);
            warn!(
                "dropping oldest host traffic batch {}: queue is full at {} batches",
                oldest.report_id, self.limits.max_batches
            );
            self.remove_file(&oldest.report_id);
        }
    }

    fn remove_file(&self, report_id: &str) {
        match fs::remove_file(self.file_path(report_id)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => warn!("could not delete host traffic batch {report_id}: {error}"),
        }
    }

    fn quarantine(&self, path: &Path, name: &str) {
        let rejected = self.root.join(REJECTED_DIR);
        let moved = create_private_dir(&self.root)
            .and_then(|()| create_private_dir(&rejected))
            .and_then(|()| fs::rename(path, rejected.join(name)));
        if moved.is_err() {
            let _ = fs::remove_file(path);
        }
        if let Ok(read) = fs::read_dir(&rejected) {
            let mut kept: Vec<PathBuf> =
                read.filter_map(|entry| Some(entry.ok()?.path())).collect();
            kept.sort();
            while kept.len() > MAX_REJECTED_KEPT {
                let _ = fs::remove_file(kept.remove(0));
            }
        }
    }
}

impl fmt::Debug for HostTrafficQueue {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("HostTrafficQueue")
            .field("root", &self.root)
            .field("batches", &self.items.len())
            .finish()
    }
}

pub(super) fn read_host_batch(path: &Path) -> Result<HostTrafficBatch, String> {
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    let batch: HostTrafficBatch =
        serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("");
    if batch.report_id != stem {
        return Err("report id does not match file name".to_string());
    }
    validate_batch(&batch)?;
    Ok(batch)
}

fn validate_batch(batch: &HostTrafficBatch) -> Result<(), String> {
    if !crate::checkpoint::is_report_id(&batch.report_id) {
        return Err("invalid report id".to_string());
    }
    if batch.boot_id.is_empty() || batch.boot_id.len() > 128 {
        return Err("invalid boot id".to_string());
    }
    if batch.interfaces.len() > MAX_REPORT_INTERFACES {
        return Err("too many interfaces".to_string());
    }
    let mut names = HashSet::new();
    for interface in &batch.interfaces {
        if !is_valid_interface_name(&interface.name) {
            return Err("invalid interface name".to_string());
        }
        if !names.insert(interface.name.as_str()) {
            return Err("duplicate interface name".to_string());
        }
    }
    Ok(())
}
