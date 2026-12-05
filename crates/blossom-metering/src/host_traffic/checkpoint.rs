//! The durable host counter checkpoint and its pure delta rules.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tracing::warn;

use super::classify::ClassifiedInterface;
use super::queue::HostInterfaceDelta;
use crate::traffic::{create_private_dir, write_atomic};

pub(super) const CHECKPOINT_FILE: &str = "host_traffic_checkpoint.json";

/// Largest integer a JavaScript client can represent exactly. The wire
/// contract calls the deltas non-negative safe integers.
const MAX_SAFE_BYTES: u64 = (1 << 53) - 1;

/// Raw kernel counters for every non-noise interface, keyed by boot id.
///
/// `interfaces` maps an interface name to `(rx_bytes, tx_bytes)` as last
/// observed by a successful collection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCheckpoint {
    pub boot_id: String,
    #[serde(default, with = "interface_counters")]
    pub interfaces: BTreeMap<String, (u64, u64)>,
}

impl HostCheckpoint {
    #[must_use]
    pub fn new(boot_id: impl Into<String>) -> Self {
        Self {
            boot_id: boot_id.into(),
            interfaces: BTreeMap::new(),
        }
    }
}

/// The deltas to report and the checkpoint that must be persisted after the
/// batch containing them is durably sealed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct DeltaOutcome {
    pub(super) deltas: Vec<HostInterfaceDelta>,
    pub(super) next: HostCheckpoint,
}

/// Applies every `host-traffic-v1` delta rule for the interfaces visible in
/// the current sample:
///
/// - no checkpoint (fresh install): baseline only, delta 0;
/// - same boot, known interface, non-decreasing counters: counter difference;
/// - same boot, known interface, counter reset/wrap: current counter;
/// - changed boot id (reboot while the agent was down): current counter;
/// - same boot, unknown interface (hot-plug/first seen): baseline only, delta 0;
/// - interfaces that disappeared are absent from the next checkpoint.
pub(super) fn compute_deltas(
    previous: Option<&HostCheckpoint>,
    boot_id: &str,
    interfaces: &[ClassifiedInterface],
) -> DeltaOutcome {
    let mut next = HostCheckpoint::new(boot_id);
    let mut deltas = Vec::with_capacity(interfaces.len());
    for interface in interfaces {
        next.interfaces.insert(
            interface.name.clone(),
            (interface.rx_bytes, interface.tx_bytes),
        );
        let (rx_bytes, tx_bytes) = match previous {
            None => (0, 0),
            Some(previous) if previous.boot_id != boot_id => {
                (interface.rx_bytes, interface.tx_bytes)
            }
            Some(previous) => match previous.interfaces.get(&interface.name) {
                Some(&(last_rx, last_tx)) => (
                    delta_after(interface.rx_bytes, last_rx),
                    delta_after(interface.tx_bytes, last_tx),
                ),
                None => (0, 0),
            },
        };
        deltas.push(HostInterfaceDelta {
            name: interface.name.clone(),
            rx_bytes: rx_bytes.min(MAX_SAFE_BYTES),
            tx_bytes: tx_bytes.min(MAX_SAFE_BYTES),
            is_default_physical: interface.is_default_physical,
        });
    }
    DeltaOutcome { deltas, next }
}

/// A strictly smaller current counter is a wrap or reset, so the new value is
/// already the delta since the previous observation.
fn delta_after(current: u64, previous: u64) -> u64 {
    if current >= previous {
        current - previous
    } else {
        current
    }
}

/// On-disk counters use the spec's `{ "rx": …, "tx": … }` object shape while
/// the in-memory map stays the task-mandated `(rx, tx)` tuple.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCounters {
    rx: u64,
    tx: u64,
}

mod interface_counters {
    use std::collections::BTreeMap;

    use serde::ser::SerializeMap as _;
    use serde::{Deserialize, Deserializer, Serializer};

    use super::StoredCounters;

    pub(super) fn serialize<S>(
        counters: &BTreeMap<String, (u64, u64)>,
        serializer: S,
    ) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut map = serializer.serialize_map(Some(counters.len()))?;
        for (name, (rx, tx)) in counters {
            map.serialize_entry(name, &StoredCounters { rx: *rx, tx: *tx })?;
        }
        map.end()
    }

    pub(super) fn deserialize<'de, D>(
        deserializer: D,
    ) -> Result<BTreeMap<String, (u64, u64)>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let stored = BTreeMap::<String, StoredCounters>::deserialize(deserializer)?;
        Ok(stored
            .into_iter()
            .map(|(name, counters)| (name, (counters.rx, counters.tx)))
            .collect())
    }
}

/// Owns `<state_dir>/host_traffic_checkpoint.json`.
#[derive(Debug, Clone)]
pub(super) struct HostCheckpointStore {
    dir: PathBuf,
}

impl HostCheckpointStore {
    pub(super) fn new(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
        }
    }

    pub(super) fn path(&self) -> PathBuf {
        self.dir.join(CHECKPOINT_FILE)
    }

    /// Reads the checkpoint. Any read or decode failure is treated like a
    /// fresh install: the caller starts from a zero delta baseline. The
    /// warning deliberately contains no counter values.
    pub(super) fn load(&self) -> Option<HostCheckpoint> {
        let bytes = match std::fs::read(self.path()) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
            Err(error) => {
                warn!("cannot read host traffic checkpoint; starting from a new baseline: {error}");
                return None;
            }
        };
        match serde_json::from_slice::<HostCheckpoint>(&bytes) {
            Ok(checkpoint) if checkpoint.boot_id.trim().is_empty() => {
                warn!("host traffic checkpoint has an empty boot id; starting from a new baseline");
                None
            }
            Ok(checkpoint) if checkpoint.boot_id.len() > 128 => {
                warn!(
                    "host traffic checkpoint has an oversized boot id; starting from a new baseline"
                );
                None
            }
            Ok(checkpoint) => Some(checkpoint),
            Err(error) => {
                // Never echo the decoded content: a malformed file may still
                // contain counter values.
                warn!(
                    line = error.line(),
                    column = error.column(),
                    "cannot decode host traffic checkpoint; starting from a new baseline"
                );
                None
            }
        }
    }

    /// Replaces the checkpoint atomically (temp file, fsync, rename, directory
    /// fsync) with mode `0600`.
    pub(super) fn save(&self, checkpoint: &HostCheckpoint) -> io::Result<()> {
        let bytes = serde_json::to_vec(checkpoint).map_err(io::Error::other)?;
        create_private_dir(&self.dir)?;
        write_atomic(&self.dir, CHECKPOINT_FILE, &bytes)
    }
}
