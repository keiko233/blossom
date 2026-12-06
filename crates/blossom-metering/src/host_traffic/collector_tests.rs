use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};

use super::checkpoint::HostCheckpoint;
use super::classify::{HostProbe, UnsupportedHostProbe};
use super::collector::HostTrafficCollector;
use super::proc::HostProbeError;
use super::queue::{HostReportSink, HostSendOutcome, HostTrafficBatch};
use super::supported;

const ROUTE_HEADER: &str =
    "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n";

fn unique_dir() -> PathBuf {
    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    std::env::temp_dir().join(format!(
        "blossom-host-collector-{}-{}",
        std::process::id(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    ))
}

fn at(seconds: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(1_800_000_000 + seconds, 0).unwrap()
}

fn net_dev(rows: &[(String, u64, u64)]) -> String {
    let mut text = String::from(
        "Inter-|   Receive                                                |  Transmit\n\
         face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n",
    );
    for (name, rx, tx) in rows {
        text.push_str(&format!("{name}: {rx} 0 0 0 0 0 0 0 {tx} 0 0 0 0 0 0 0\n"));
    }
    text
}

struct FakeState {
    boot_id: String,
    net_dev: String,
    route: String,
    devices: HashSet<String>,
}

#[derive(Clone)]
struct FakeProbe {
    state: Arc<Mutex<FakeState>>,
}

impl FakeProbe {
    fn new(boot_id: &str, rows: &[(&str, u64, u64)]) -> Self {
        Self {
            state: Arc::new(Mutex::new(FakeState {
                boot_id: boot_id.to_string(),
                net_dev: net_dev(
                    &rows
                        .iter()
                        .map(|(name, rx, tx)| ((*name).to_string(), *rx, *tx))
                        .collect::<Vec<_>>(),
                ),
                route: ROUTE_HEADER.to_string(),
                devices: HashSet::new(),
            })),
        }
    }

    fn with_devices(self, devices: &[&str]) -> Self {
        self.state.lock().unwrap().devices = devices.iter().map(ToString::to_string).collect();
        self
    }

    fn set_counters(&self, rows: &[(&str, u64, u64)]) {
        self.state.lock().unwrap().net_dev = net_dev(
            &rows
                .iter()
                .map(|(name, rx, tx)| ((*name).to_string(), *rx, *tx))
                .collect::<Vec<_>>(),
        );
    }

    fn set_boot_id(&self, boot_id: &str) {
        self.state.lock().unwrap().boot_id = boot_id.to_string();
    }

    fn set_route(&self, route: &str) {
        self.state.lock().unwrap().route = route.to_string();
    }
}

impl HostProbe for FakeProbe {
    fn read_net_dev(&self) -> Result<String, HostProbeError> {
        Ok(self.state.lock().unwrap().net_dev.clone())
    }

    fn read_route(&self) -> Result<String, HostProbeError> {
        Ok(self.state.lock().unwrap().route.clone())
    }

    fn read_boot_id(&self) -> Result<String, HostProbeError> {
        Ok(self.state.lock().unwrap().boot_id.clone())
    }

    fn has_device_link(&self, name: &str) -> bool {
        self.state.lock().unwrap().devices.contains(name)
    }
}

enum Fault {
    Delivered,
    Retry,
    Rejected,
}

struct RecordingSink {
    script: Mutex<VecDeque<Fault>>,
    sent: Mutex<Vec<String>>,
}

impl RecordingSink {
    fn new(faults: impl IntoIterator<Item = Fault>) -> Self {
        Self {
            script: Mutex::new(faults.into_iter().collect()),
            sent: Mutex::new(Vec::new()),
        }
    }

    fn push(&self, faults: impl IntoIterator<Item = Fault>) {
        self.script.lock().unwrap().extend(faults);
    }

    fn sent_ids(&self) -> Vec<String> {
        self.sent.lock().unwrap().clone()
    }
}

impl HostReportSink for RecordingSink {
    async fn send(&self, batch: &HostTrafficBatch) -> HostSendOutcome {
        self.sent.lock().unwrap().push(batch.report_id.clone());
        match self.script.lock().unwrap().pop_front() {
            Some(Fault::Retry) => HostSendOutcome::Retry("offline".to_string()),
            Some(Fault::Rejected) => HostSendOutcome::Rejected("conflict".to_string()),
            Some(Fault::Delivered) | None => HostSendOutcome::Delivered,
        }
    }
}

fn names(batch: &HostTrafficBatch) -> Vec<&str> {
    batch
        .interfaces
        .iter()
        .map(|interface| interface.name.as_str())
        .collect()
}

fn checkpoint_path(dir: &Path) -> PathBuf {
    dir.join("host_traffic_checkpoint.json")
}

#[test]
fn unsupported_platform_yields_nothing_and_writes_no_checkpoint() {
    assert_eq!(supported(), cfg!(target_os = "linux"));
    let dir = unique_dir();
    let mut collector = HostTrafficCollector::with_probe(UnsupportedHostProbe, &dir, at(0));
    assert_eq!(collector.collect(at(0)).unwrap(), None);
    assert!(!checkpoint_path(&dir).exists());
    assert!(!UnsupportedHostProbe::supported());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn first_collection_records_a_zero_baseline_and_filters_noise() {
    let dir = unique_dir();
    let probe = FakeProbe::new(
        "boot-a",
        &[
            ("lo", 1, 2),
            ("eth0", 100, 200),
            ("docker0", 3, 4),
            ("veth12", 5, 6),
        ],
    )
    .with_devices(&["eth0"]);
    let mut collector = HostTrafficCollector::with_probe(probe, &dir, at(0));

    let batch = collector.collect(at(0)).unwrap().unwrap();

    assert_eq!(batch.window_started_at, at(0));
    assert_eq!(batch.window_ended_at, at(0));
    // docker0 is not in the noise filter; it is reported but never
    // default-physical because it has no device link and is not the route.
    assert_eq!(names(&batch), vec!["eth0", "docker0"]);
    assert_eq!(
        (batch.interfaces[0].rx_bytes, batch.interfaces[0].tx_bytes),
        (0, 0)
    );
    assert!(batch.interfaces[0].is_default_physical);
    assert!(!batch.interfaces[1].is_default_physical);
    assert!(checkpoint_path(&dir).exists());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn later_collections_report_deltas_against_the_previous_window() {
    let dir = unique_dir();
    let probe = FakeProbe::new("boot-a", &[("eth0", 100, 200)]).with_devices(&["eth0"]);
    let mut collector = HostTrafficCollector::with_probe(probe.clone(), &dir, at(0));
    collector.collect(at(0)).unwrap();

    probe.set_counters(&[("eth0", 150, 260)]);
    let batch = collector.collect(at(60)).unwrap().unwrap();

    assert_eq!(batch.window_started_at, at(0));
    assert_eq!(batch.window_ended_at, at(60));
    assert_eq!(
        (batch.interfaces[0].rx_bytes, batch.interfaces[0].tx_bytes),
        (50, 60)
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn reboot_while_down_uses_each_current_counter_as_delta() {
    let dir = unique_dir();
    let probe = FakeProbe::new("boot-a", &[("eth0", 100, 200)]).with_devices(&["eth0"]);
    let mut collector = HostTrafficCollector::with_probe(probe.clone(), &dir, at(0));
    collector.collect(at(0)).unwrap();

    probe.set_boot_id("boot-b");
    probe.set_counters(&[("eth0", 5, 6), ("eth1", 7, 8)]);
    let batch = collector.collect(at(60)).unwrap().unwrap();

    assert_eq!(names(&batch), vec!["eth0", "eth1"]);
    assert_eq!(
        (batch.interfaces[0].rx_bytes, batch.interfaces[0].tx_bytes),
        (5, 6)
    );
    assert_eq!(
        (batch.interfaces[1].rx_bytes, batch.interfaces[1].tx_bytes),
        (7, 8)
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn default_route_interface_is_default_physical_without_a_device_link() {
    let dir = unique_dir();
    let probe = FakeProbe::new("boot-a", &[("eth0", 1, 2), ("eth1", 3, 4), ("eth2", 5, 6)])
        .with_devices(&["eth0"]);
    let mut collector = HostTrafficCollector::with_probe(probe.clone(), &dir, at(0));
    probe.set_route(&format!(
        "{ROUTE_HEADER}\
eth1\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n"
    ));

    let batch = collector.collect(at(0)).unwrap().unwrap();
    assert_eq!(names(&batch), vec!["eth0", "eth1", "eth2"]);
    assert!(batch.interfaces[0].is_default_physical);
    assert!(batch.interfaces[1].is_default_physical);
    assert!(!batch.interfaces[2].is_default_physical);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn caps_reports_at_64_interfaces_in_contract_order() {
    let dir = unique_dir();
    let mut rows: Vec<(String, u64, u64)> = (0..70)
        .map(|index| (format!("if{index:02}"), index as u64, index as u64))
        .collect();
    rows.push(("eth9".to_string(), 1, 1));
    let row_refs: Vec<(&str, u64, u64)> = rows
        .iter()
        .map(|(name, rx, tx)| (name.as_str(), *rx, *tx))
        .collect();
    let probe = FakeProbe::new("boot-a", &row_refs).with_devices(&["eth9"]);
    let mut collector = HostTrafficCollector::with_probe(probe, &dir, at(0));

    let batch = collector.collect(at(0)).unwrap().unwrap();

    assert_eq!(batch.interfaces.len(), 64);
    assert_eq!(batch.interfaces[0].name, "eth9");
    assert!(batch.interfaces[0].is_default_physical);
    assert_eq!(batch.interfaces[1].name, "if00");
    assert_eq!(batch.interfaces[63].name, "if62");
    let checkpoint: HostCheckpoint =
        serde_json::from_slice(&std::fs::read(checkpoint_path(&dir)).unwrap()).unwrap();
    assert_eq!(
        checkpoint.interfaces.len(),
        71,
        "all interfaces stay tracked"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn sealed_batch_survives_a_crash_before_checkpoint_advance() {
    let dir = unique_dir();
    let probe = FakeProbe::new("boot-a", &[("eth0", 100, 200)]).with_devices(&["eth0"]);
    let mut collector = HostTrafficCollector::with_probe(probe.clone(), &dir, at(0));
    let first = collector.collect(at(0)).unwrap().unwrap();
    let checkpoint_before = std::fs::read(checkpoint_path(&dir)).unwrap();

    probe.set_counters(&[("eth0", 150, 260)]);
    let second = collector.collect(at(60)).unwrap().unwrap();
    // Simulate a crash after the batch file was sealed but before the new
    // checkpoint replaced the old one.
    std::fs::write(checkpoint_path(&dir), checkpoint_before).unwrap();
    drop(collector);

    let reopened = HostTrafficCollector::with_probe(probe, &dir, at(120));
    assert_eq!(reopened.queued_batch_count(), 2);
    let sink = RecordingSink::new([Fault::Delivered, Fault::Delivered]);
    reopened.flush(&sink).await;
    assert_eq!(
        sink.sent_ids(),
        vec![first.report_id.clone(), second.report_id.clone()]
    );
    assert_eq!(reopened.queued_batch_count(), 0);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn flush_stops_at_retry_and_releases_delivered_and_rejected_batches() {
    let dir = unique_dir();
    let probe = FakeProbe::new("boot-a", &[("eth0", 100, 200)]).with_devices(&["eth0"]);
    let mut collector = HostTrafficCollector::with_probe(probe.clone(), &dir, at(0));
    collector.collect(at(0)).unwrap();
    probe.set_counters(&[("eth0", 110, 220)]);
    collector.collect(at(60)).unwrap();
    assert_eq!(collector.queued_batch_count(), 2);

    let sink = RecordingSink::new([Fault::Retry]);
    collector.flush(&sink).await;
    assert_eq!(sink.sent_ids().len(), 1);
    assert_eq!(collector.queued_batch_count(), 2);

    sink.push([Fault::Delivered, Fault::Rejected]);
    collector.flush(&sink).await;
    assert_eq!(collector.queued_batch_count(), 0);
    let queue_dir = dir.join("host_traffic_queue");
    assert_eq!(
        std::fs::read_dir(queue_dir)
            .unwrap()
            .filter(|entry| entry
                .as_ref()
                .is_ok_and(|entry| entry.path().extension().is_some_and(|ext| ext == "json")))
            .count(),
        0
    );
    std::fs::remove_dir_all(&dir).unwrap();
}
