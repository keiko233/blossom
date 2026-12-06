//! Host NIC traffic reports over protocol v2.
//!
//! The collector in [`blossom_metering`] seals each report to disk and releases
//! it only after `host_traffic.ack`. A report with no acknowledgement (a
//! dropped session or a deadline) stays queued under the same `reportId`, so
//! the next session resends the exact same bytes and the control plane can
//! answer `duplicate`.
//!
//! Collection never waits on the socket. The reporter owns its own task, and
//! each flush is a bounded round trip to the session task.

use std::collections::HashSet;
use std::future::Future;
use std::time::Duration;

use chrono::Utc;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;
use tracing::error;

use crate::codec::{
    HostTrafficInterface, HostTrafficReport, MAX_SAFE_INTEGER, host_interface_name_ok, report_id_ok,
};
use crate::session::{HostTrafficOutcome, HostTrafficPorts, HostTrafficRequest};
use blossom_metering::{HostReportSink, HostSendOutcome, HostTrafficBatch, HostTrafficCollector};

/// How long a report may wait for its `host_traffic.ack` before it is retried.
pub const ACK_DEADLINE: Duration = Duration::from_secs(15);

/// Delivers sealed host-traffic batches through the live v2 session.
pub struct HostSessionSink {
    requests: mpsc::Sender<HostTrafficRequest>,
    online: watch::Receiver<bool>,
}

impl HostSessionSink {
    pub fn new(requests: mpsc::Sender<HostTrafficRequest>, online: watch::Receiver<bool>) -> Self {
        Self { requests, online }
    }
}

impl HostReportSink for HostSessionSink {
    fn send(&self, batch: &HostTrafficBatch) -> impl Future<Output = HostSendOutcome> + Send {
        let online = *self.online.borrow();
        let report = to_report(batch);
        let requests = self.requests.clone();
        async move {
            if !online {
                return HostSendOutcome::Retry(
                    "the control plane session is not connected".to_string(),
                );
            }
            let report = match report {
                Ok(report) => report,
                Err(reason) => return HostSendOutcome::Rejected(reason),
            };
            let (reply, outcome) = oneshot::channel();
            match tokio::time::timeout(
                ACK_DEADLINE,
                requests.send(HostTrafficRequest { report, reply }),
            )
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(_)) => {
                    return HostSendOutcome::Retry(
                        "the host traffic channel is closed".to_string(),
                    );
                }
                Err(_) => {
                    return HostSendOutcome::Retry(
                        "timed out queueing the host traffic report".to_string(),
                    );
                }
            }
            match tokio::time::timeout(ACK_DEADLINE, outcome).await {
                Ok(Ok(HostTrafficOutcome::Accepted)) => HostSendOutcome::Delivered,
                Ok(Ok(
                    HostTrafficOutcome::Conflict(reason) | HostTrafficOutcome::Rejected(reason),
                )) => HostSendOutcome::Rejected(reason),
                Ok(Err(_)) => HostSendOutcome::Retry(
                    "the connection ended before host_traffic.ack".to_string(),
                ),
                Err(_) => {
                    HostSendOutcome::Retry("no host_traffic.ack before the deadline".to_string())
                }
            }
        }
    }
}

/// Converts a sealed batch to the wire payload. The queue validates the same
/// shape before sealing; this repeats the wire checks so a future queue change
/// cannot strand an unfixable batch at the head of the queue.
fn to_report(batch: &HostTrafficBatch) -> Result<HostTrafficReport, String> {
    if !report_id_ok(&batch.report_id) {
        return Err(format!(
            "invalid host traffic report id {}",
            batch.report_id
        ));
    }
    if batch.boot_id.is_empty() || batch.boot_id.len() > 128 {
        return Err("invalid host traffic boot id".to_string());
    }
    if batch.window_ended_at < batch.window_started_at {
        return Err("host traffic window runs backwards".to_string());
    }
    if batch.interfaces.len() > 64 {
        return Err("too many host traffic interfaces".to_string());
    }
    let mut names = HashSet::new();
    for interface in &batch.interfaces {
        if !host_interface_name_ok(&interface.name) {
            return Err("invalid host traffic interface name".to_string());
        }
        if !names.insert(interface.name.as_str()) {
            return Err("duplicate host traffic interface name".to_string());
        }
        if interface.rx_bytes > MAX_SAFE_INTEGER || interface.tx_bytes > MAX_SAFE_INTEGER {
            return Err("host traffic byte delta exceeds the safe integer range".to_string());
        }
    }
    let interfaces = batch
        .interfaces
        .iter()
        .map(|interface| HostTrafficInterface {
            name: interface.name.clone(),
            rx_bytes: interface.rx_bytes,
            tx_bytes: interface.tx_bytes,
            is_default_physical: interface.is_default_physical,
        })
        .collect();
    Ok(HostTrafficReport {
        report_id: batch.report_id.clone(),
        boot_id: batch.boot_id.clone(),
        window_started_at: batch.window_started_at,
        window_ended_at: batch.window_ended_at,
        interfaces,
    })
}

/// Drives the host reporter until `cancel` fires. It collects on each interval
/// and flushes on each interval and whenever a session comes online, so reports
/// queued while offline (or before a restart) go out without waiting for the
/// next tick.
pub async fn run_host_reporter(
    mut collector: HostTrafficCollector,
    ports: HostTrafficPorts,
    interval: Duration,
    cancel: CancellationToken,
) {
    let HostTrafficPorts {
        requests,
        mut online,
    } = ports;
    let sink = HostSessionSink::new(requests, online.clone());
    let mut tick = tokio::time::interval(interval);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tick.tick() => {
                let Some(returned) = collect_and_flush(collector, &sink).await else {
                    return;
                };
                collector = returned;
            }
            changed = online.changed() => {
                if changed.is_err() {
                    error!("host traffic reporter stopped: the session bridge closed");
                    return;
                }
                if *online.borrow() {
                    collector.flush(&sink).await;
                }
            }
        }
    }
}

/// Runs one synchronous collection on a blocking thread, then flushes the
/// queue. A probe or checkpoint failure is logged without counter values; the
/// next successful collection covers the gap because the checkpoint did not
/// advance.
async fn collect_and_flush(
    mut collector: HostTrafficCollector,
    sink: &HostSessionSink,
) -> Option<HostTrafficCollector> {
    let collect = tokio::task::spawn_blocking(move || {
        let result = collector.collect(Utc::now());
        (collector, result)
    })
    .await;
    let Ok(result) = collect else {
        error!("host traffic collection stopped after a panic");
        return None;
    };
    let (returned, collected) = result;
    match collected {
        Ok(Some(_)) => {}
        Ok(None) => {}
        Err(reason) => error!("host traffic collection failed: {reason}"),
    }
    returned.flush(sink).await;
    Some(returned)
}
