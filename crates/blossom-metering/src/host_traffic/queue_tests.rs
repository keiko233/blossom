use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::{DateTime, Duration, Utc};

use super::queue::{
    HostInterfaceDelta, HostTrafficBatch, HostTrafficQueue, MAX_HOST_QUEUE_AGE_DAYS,
    MAX_HOST_QUEUE_BATCHES, QueueLimits, new_host_report_id,
};

fn unique_dir() -> PathBuf {
    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    std::env::temp_dir().join(format!(
        "blossom-host-queue-{}-{}",
        std::process::id(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    ))
}

fn at(seconds: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(1_800_000_000 + seconds, 0).unwrap()
}

fn delta(name: &str) -> HostInterfaceDelta {
    HostInterfaceDelta {
        name: name.to_string(),
        rx_bytes: 10,
        tx_bytes: 20,
        is_default_physical: true,
    }
}

fn batch(report_id: &str, ended_at: DateTime<Utc>) -> HostTrafficBatch {
    HostTrafficBatch {
        report_id: report_id.to_string(),
        boot_id: "boot-a".to_string(),
        window_started_at: ended_at - Duration::seconds(60),
        window_ended_at: ended_at,
        interfaces: vec![delta("eth0")],
    }
}

fn batch_files(state_dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(state_dir.join("host_traffic_queue"))
        .map(|read| {
            read.filter_map(|entry| {
                let entry = entry.ok()?;
                entry
                    .file_type()
                    .ok()?
                    .is_file()
                    .then(|| entry.file_name().to_string_lossy().into_owned())
            })
            .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

#[test]
fn seals_camel_case_json_named_by_report_id_with_private_permissions() {
    let dir = unique_dir();
    let mut queue = HostTrafficQueue::open(&dir, at(0));
    let value = batch("ht-00000000000000000000000001", at(60));

    queue.seal(&value).unwrap();

    let path = dir
        .join("host_traffic_queue")
        .join(format!("{}.json", value.report_id));
    let json: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(json["reportId"], value.report_id);
    assert_eq!(json["bootId"], "boot-a");
    assert!(json.get("windowStartedAt").is_some());
    assert!(json.get("windowEndedAt").is_some());
    assert_eq!(json["interfaces"][0]["isDefaultPhysical"], true);
    assert!(json.get("report_id").is_none());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn lists_oldest_first_with_report_id_tiebreak() {
    let dir = unique_dir();
    let mut queue = HostTrafficQueue::open(&dir, at(0));
    queue.seal(&batch("ht-00000020", at(20))).unwrap();
    queue.seal(&batch("ht-00000010-late", at(10))).unwrap();
    queue.seal(&batch("ht-00000010-early", at(10))).unwrap();

    assert_eq!(queue.oldest().unwrap().report_id, "ht-00000010-early");
    assert_eq!(
        queue.batch_ids(),
        vec!["ht-00000010-early", "ht-00000010-late", "ht-00000020"]
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn queue_constants_match_the_contract() {
    assert_eq!(MAX_HOST_QUEUE_BATCHES, 1000);
    assert_eq!(MAX_HOST_QUEUE_AGE_DAYS, 7);
}

#[test]
fn bounds_the_queue_and_drops_oldest() {
    let dir = unique_dir();
    let limits = QueueLimits {
        max_batches: 3,
        ..QueueLimits::default()
    };
    let mut queue = HostTrafficQueue::with_limits(&dir, at(0), limits);
    for index in 0..4 {
        queue
            .seal(&batch(&format!("ht-0000000{index}"), at(index)))
            .unwrap();
    }
    assert_eq!(
        queue.batch_ids(),
        vec!["ht-00000001", "ht-00000002", "ht-00000003"]
    );
    assert_eq!(batch_files(&dir).len(), 3);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn expires_batches_older_than_the_retention() {
    let dir = unique_dir();
    let limits = QueueLimits {
        max_age: Duration::hours(1),
        ..QueueLimits::default()
    };
    let mut queue = HostTrafficQueue::with_limits(&dir, at(0), limits);
    queue.seal(&batch("ht-0000000old", at(0))).unwrap();
    assert_eq!(queue.len(), 1);

    let reopened = HostTrafficQueue::with_limits(&dir, at(2 * 3600), limits);
    assert_eq!(reopened.len(), 0);
    assert!(batch_files(&dir).is_empty());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn ack_releases_only_the_named_batch() {
    let dir = unique_dir();
    let mut queue = HostTrafficQueue::open(&dir, at(0));
    queue.seal(&batch("ht-0000000a", at(1))).unwrap();
    queue.seal(&batch("ht-0000000b", at(2))).unwrap();

    queue.ack("ht-0000000a");
    assert_eq!(queue.batch_ids(), vec!["ht-0000000b"]);
    assert_eq!(batch_files(&dir), vec!["ht-0000000b.json"]);

    queue.ack("unknown");
    assert_eq!(queue.len(), 1);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn reopen_recovers_sealed_batches_after_a_crash() {
    let dir = unique_dir();
    let mut first = HostTrafficQueue::open(&dir, at(0));
    first.seal(&batch("ht-0000000a", at(10))).unwrap();
    first.seal(&batch("ht-0000000b", at(20))).unwrap();
    drop(first);

    let reopened = HostTrafficQueue::open(&dir, at(30));
    assert_eq!(reopened.batch_ids(), vec!["ht-0000000a", "ht-0000000b"]);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn corrupt_files_are_quarantined_and_half_writes_removed() {
    let dir = unique_dir();
    let queue_dir = dir.join("host_traffic_queue");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let good = batch("ht-0000000good", at(10));
    std::fs::write(
        queue_dir.join("ht-0000000good.json"),
        serde_json::to_vec(&good).unwrap(),
    )
    .unwrap();
    std::fs::write(queue_dir.join("junk.json"), "{ not json").unwrap();
    std::fs::write(queue_dir.join("half.json.tmp"), "{").unwrap();

    let queue = HostTrafficQueue::open(&dir, at(20));
    assert_eq!(queue.batch_ids(), vec!["ht-0000000good"]);
    assert!(!queue_dir.join("half.json.tmp").exists());
    let rejected: Vec<String> = std::fs::read_dir(queue_dir.join("rejected"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(rejected, vec!["junk.json"]);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn report_ids_are_unique_ulid_style_and_within_the_wire_grammar() {
    let ids: HashSet<String> = (0..500).map(|_| new_host_report_id(at(0))).collect();
    assert_eq!(ids.len(), 500);
    for id in &ids {
        assert!(id.starts_with("ht-"));
        assert_eq!(id.len(), 29);
        assert!(
            id[3..]
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte.is_ascii_uppercase())
        );
        assert!((8..=128).contains(&id.len()));
        assert!(
            id.bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        );
    }
    // The ULID timestamp prefix sorts older ids first.
    assert!(new_host_report_id(at(0)) < new_host_report_id(at(60 * 60)));
}
