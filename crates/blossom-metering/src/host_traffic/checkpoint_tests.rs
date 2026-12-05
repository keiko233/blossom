use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use super::checkpoint::{HostCheckpoint, HostCheckpointStore, compute_deltas};
use super::classify::ClassifiedInterface;

fn unique_dir() -> PathBuf {
    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    std::env::temp_dir().join(format!(
        "blossom-host-checkpoint-{}-{}",
        std::process::id(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    ))
}

fn interface(
    name: &str,
    rx_bytes: u64,
    tx_bytes: u64,
    is_default_physical: bool,
) -> ClassifiedInterface {
    ClassifiedInterface {
        name: name.to_string(),
        rx_bytes,
        tx_bytes,
        is_default_physical,
    }
}

fn checkpoint(boot_id: &str, rows: &[(&str, u64, u64)]) -> HostCheckpoint {
    HostCheckpoint {
        boot_id: boot_id.to_string(),
        interfaces: rows
            .iter()
            .map(|(name, rx, tx)| ((*name).to_string(), (*rx, *tx)))
            .collect::<BTreeMap<_, _>>(),
    }
}

#[test]
fn checkpoint_round_trips_and_is_private() {
    let dir = unique_dir();
    let store = HostCheckpointStore::new(&dir);
    let value = checkpoint("boot-a", &[("eth0", 10, 20), ("eth1", 30, 40)]);
    store.save(&value).unwrap();

    assert_eq!(store.load(), Some(value.clone()));
    let json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(store.path()).unwrap()).unwrap();
    assert_eq!(json["bootId"], "boot-a");
    assert_eq!(json["interfaces"]["eth0"]["rx"], 10);
    assert_eq!(json["interfaces"]["eth0"]["tx"], 20);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(store.path())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn corrupt_checkpoint_is_treated_as_absent() {
    let dir = unique_dir();
    let store = HostCheckpointStore::new(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(store.path(), "{ not json with 12345 counter bytes").unwrap();

    assert_eq!(store.load(), None);
    // A later save replaces the corrupt file with a valid checkpoint.
    let value = checkpoint("boot-a", &[("eth0", 1, 2)]);
    store.save(&value).unwrap();
    assert_eq!(store.load(), Some(value));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn fresh_install_records_baseline_with_zero_delta() {
    let outcome = compute_deltas(
        None,
        "boot-a",
        &[
            interface("eth0", 100, 200, true),
            interface("eth1", 7, 8, false),
        ],
    );
    assert_eq!(outcome.deltas.len(), 2);
    assert_eq!(
        (outcome.deltas[0].rx_bytes, outcome.deltas[0].tx_bytes),
        (0, 0)
    );
    assert_eq!(
        (outcome.deltas[1].rx_bytes, outcome.deltas[1].tx_bytes),
        (0, 0)
    );
    assert_eq!(outcome.next.interfaces.get("eth0"), Some(&(100, 200)));
    assert_eq!(outcome.next.interfaces.get("eth1"), Some(&(7, 8)));
}

#[test]
fn same_boot_known_interfaces_subtract_without_underflow() {
    let previous = checkpoint("boot-a", &[("eth0", 100, 200)]);
    let outcome = compute_deltas(
        Some(&previous),
        "boot-a",
        &[interface("eth0", 150, 260, true)],
    );
    assert_eq!(
        (outcome.deltas[0].rx_bytes, outcome.deltas[0].tx_bytes),
        (50, 60)
    );
}

#[test]
fn counter_wrap_or_reset_uses_current_value() {
    let previous = checkpoint("boot-a", &[("eth0", 100, 200)]);
    let outcome = compute_deltas(
        Some(&previous),
        "boot-a",
        &[interface("eth0", 40, 30, true)],
    );
    assert_eq!(
        (outcome.deltas[0].rx_bytes, outcome.deltas[0].tx_bytes),
        (40, 30)
    );
}

#[test]
fn boot_change_treats_every_interface_as_new_counters() {
    let previous = checkpoint("boot-a", &[("eth0", 100, 200)]);
    let outcome = compute_deltas(
        Some(&previous),
        "boot-b",
        &[
            interface("eth0", 5, 6, true),
            interface("eth1", 7, 8, false),
        ],
    );
    assert_eq!(
        (outcome.deltas[0].rx_bytes, outcome.deltas[0].tx_bytes),
        (5, 6)
    );
    assert_eq!(
        (outcome.deltas[1].rx_bytes, outcome.deltas[1].tx_bytes),
        (7, 8)
    );
}

#[test]
fn hot_plugged_interface_only_records_a_baseline() {
    let previous = checkpoint("boot-a", &[("eth0", 100, 200)]);
    let outcome = compute_deltas(
        Some(&previous),
        "boot-a",
        &[
            interface("eth0", 120, 240, true),
            interface("eth1", 9, 10, false),
        ],
    );
    assert_eq!(
        (outcome.deltas[0].rx_bytes, outcome.deltas[0].tx_bytes),
        (20, 40)
    );
    assert_eq!(
        (outcome.deltas[1].rx_bytes, outcome.deltas[1].tx_bytes),
        (0, 0)
    );
    assert_eq!(outcome.next.interfaces.get("eth1"), Some(&(9, 10)));
}

#[test]
fn disappeared_interfaces_are_removed_from_the_next_checkpoint() {
    let previous = checkpoint("boot-a", &[("eth0", 100, 200), ("eth1", 9, 10)]);
    let outcome = compute_deltas(
        Some(&previous),
        "boot-a",
        &[interface("eth0", 150, 260, true)],
    );
    assert_eq!(outcome.next.interfaces.get("eth1"), None);
    assert_eq!(outcome.next.interfaces.get("eth0"), Some(&(150, 260)));
    assert_eq!(outcome.deltas.len(), 1);
}

#[test]
fn delta_values_are_clamped_to_safe_integers() {
    let previous = checkpoint("boot-a", &[("eth0", 0, 0)]);
    let outcome = compute_deltas(
        Some(&previous),
        "boot-a",
        &[interface("eth0", u64::MAX, u64::MAX, true)],
    );
    assert_eq!(outcome.deltas[0].rx_bytes, (1 << 53) - 1);
    assert_eq!(outcome.deltas[0].tx_bytes, (1 << 53) - 1);
}
