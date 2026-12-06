//! The host-traffic sink against a fake session, and the durable replay of a
//! report whose acknowledgement was lost.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::{Duration, Utc};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

use crate::host_traffic::{HostSessionSink, run_host_reporter};
use crate::session::{HostTrafficOutcome, HostTrafficPorts, HostTrafficRequest};
use blossom_metering::{HostInterfaceDelta, HostReportSink, HostSendOutcome, HostTrafficBatch};

fn batch(report_id: &str) -> HostTrafficBatch {
    let ended = Utc::now() - Duration::seconds(1);
    HostTrafficBatch {
        report_id: report_id.to_string(),
        boot_id: "boot-a".to_string(),
        window_started_at: ended - Duration::seconds(60),
        window_ended_at: ended,
        interfaces: vec![HostInterfaceDelta {
            name: "eth0".to_string(),
            rx_bytes: 1024,
            tx_bytes: 4096,
            is_default_physical: true,
        }],
    }
}

fn sink(
    online: bool,
) -> (
    HostSessionSink,
    mpsc::Receiver<HostTrafficRequest>,
    watch::Sender<bool>,
) {
    let (requests, receiver) = mpsc::channel(1);
    let (online_tx, online_rx) = watch::channel(online);
    (
        HostSessionSink::new(requests, online_rx),
        receiver,
        online_tx,
    )
}

fn unique_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "blossom-v2-host-traffic-{label}-{}-{}",
        std::process::id(),
        Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn queue_files(root: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(root.join("host_traffic_queue"))
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

#[tokio::test(start_paused = true)]
async fn the_reporter_collects_on_its_interval_and_ack_releases_the_batch() {
    let root = unique_dir("reporter");
    let (requests, mut receiver) = mpsc::channel(1);
    let (_online, online_rx) = watch::channel(true);
    let ports = HostTrafficPorts {
        requests,
        online: online_rx,
    };
    let cancel = CancellationToken::new();
    let reporter = tokio::spawn(run_host_reporter(
        blossom_metering::HostTrafficCollector::new(root.clone(), Utc::now()),
        ports,
        std::time::Duration::from_secs(1),
        cancel.clone(),
    ));
    let request = receiver.recv().await.expect("a sealed report");
    assert!(
        request
            .report
            .interfaces
            .iter()
            .all(|interface| interface.rx_bytes == 0 && interface.tx_bytes == 0)
    );
    assert_eq!(queue_files(&root).len(), 1);
    request.reply.send(HostTrafficOutcome::Accepted).unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(queue_files(&root).is_empty(), "the ack releases the batch");
    cancel.cancel();
    reporter.await.unwrap();
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_offline_session_retries_without_queueing_a_request() {
    let (sink, mut requests, _online) = sink(false);
    let outcome = sink.send(&batch("ht-report-offline-1")).await;
    assert!(matches!(outcome, HostSendOutcome::Retry(_)), "{outcome:?}");
    assert!(requests.try_recv().is_err());
}

#[tokio::test(start_paused = true)]
async fn an_applied_or_duplicate_acknowledgement_is_delivered() {
    let (sink, mut requests, _online) = sink(true);
    let session = tokio::spawn(async move {
        let request = requests.recv().await.unwrap();
        assert_eq!(request.report.report_id, "ht-report-applied-1");
        assert_eq!(request.report.interfaces[0].rx_bytes, 1024);
        request.reply.send(HostTrafficOutcome::Accepted).unwrap();
    });
    let outcome = sink.send(&batch("ht-report-applied-1")).await;
    session.await.unwrap();
    assert!(matches!(outcome, HostSendOutcome::Delivered));
}

#[tokio::test(start_paused = true)]
async fn a_conflicting_report_is_rejected_not_retried() {
    let (sink, mut requests, _online) = sink(true);
    let session = tokio::spawn(async move {
        let request = requests.recv().await.unwrap();
        request
            .reply
            .send(HostTrafficOutcome::Conflict(
                "different content".to_string(),
            ))
            .unwrap();
    });
    let outcome = sink.send(&batch("ht-report-conflict-1")).await;
    session.await.unwrap();
    assert!(
        matches!(outcome, HostSendOutcome::Rejected(ref reason) if reason == "different content")
    );
}

#[tokio::test(start_paused = true)]
async fn a_session_that_ends_before_the_ack_leaves_the_report_for_a_retry() {
    let (sink, mut requests, _online) = sink(true);
    let session = tokio::spawn(async move {
        let request = requests.recv().await.unwrap();
        drop(request.reply);
    });
    let outcome = sink.send(&batch("ht-report-lost-1")).await;
    session.await.unwrap();
    assert!(matches!(outcome, HostSendOutcome::Retry(_)), "{outcome:?}");
}

#[tokio::test(start_paused = true)]
async fn a_missing_acknowledgement_is_retried_at_the_deadline() {
    let (sink, mut requests, _online) = sink(true);
    let silent_session = tokio::spawn(async move {
        let request = requests.recv().await.unwrap();
        std::future::pending::<()>().await;
        drop(request);
    });
    let outcome = sink.send(&batch("ht-report-silent-1")).await;
    silent_session.abort();
    assert!(matches!(outcome, HostSendOutcome::Retry(ref reason) if reason.contains("deadline")));
}

#[tokio::test(start_paused = true)]
async fn a_report_the_wire_would_refuse_is_rejected_locally() {
    let (sink, mut requests, _online) = sink(true);
    let outcome = sink.send(&batch("bad id")).await;
    assert!(
        matches!(outcome, HostSendOutcome::Rejected(_)),
        "{outcome:?}"
    );
    assert!(requests.try_recv().is_err(), "nothing was sent");
}

#[tokio::test(start_paused = true)]
async fn wire_invalid_interface_names_are_rejected_locally() {
    let (invalid_sink, mut invalid_requests, _invalid_online) = sink(true);
    let mut invalid = batch("ht-report-bad-name-1");
    invalid.interfaces[0].name = "eth 0".to_string();
    let outcome = invalid_sink.send(&invalid).await;
    assert!(
        matches!(outcome, HostSendOutcome::Rejected(_)),
        "{outcome:?}"
    );
    assert!(invalid_requests.try_recv().is_err(), "nothing was sent");

    let (duplicate_sink, mut duplicate_requests, _duplicate_online) = sink(true);
    let mut duplicate = batch("ht-report-dup-name-1");
    duplicate.interfaces.push(duplicate.interfaces[0].clone());
    let outcome = duplicate_sink.send(&duplicate).await;
    assert!(
        matches!(outcome, HostSendOutcome::Rejected(_)),
        "{outcome:?}"
    );
    assert!(duplicate_requests.try_recv().is_err(), "nothing was sent");
}

#[tokio::test]
async fn a_report_lost_with_its_session_is_resent_byte_for_byte() {
    let root = unique_dir("replay");
    let sealed = batch("ht-report-replay-0001");
    fs::create_dir_all(root.join("host_traffic_queue")).unwrap();
    let path = root
        .join("host_traffic_queue")
        .join(format!("{}.json", sealed.report_id));
    fs::write(&path, serde_json::to_vec(&sealed).unwrap()).unwrap();

    let (sink, mut requests, _online) = sink(true);
    let session = tokio::spawn(async move {
        let first = requests.recv().await.unwrap();
        let first_payload = serde_json::to_value(&first.report).unwrap();
        drop(first.reply);

        let second = requests.recv().await.unwrap();
        assert_eq!(second.report.report_id, first_payload["reportId"]);
        assert_eq!(serde_json::to_value(&second.report).unwrap(), first_payload);
        second.reply.send(HostTrafficOutcome::Accepted).unwrap();
    });

    let collector = blossom_metering::HostTrafficCollector::new(root.clone(), Utc::now());
    let first = collector.flush(&sink).await;
    assert_eq!(queue_files(&root).len(), 1, "{first:?}");
    collector.flush(&sink).await;
    session.await.unwrap();
    assert!(
        queue_files(&root).is_empty(),
        "the acknowledged report leaves"
    );

    fs::remove_dir_all(&root).unwrap();
}
