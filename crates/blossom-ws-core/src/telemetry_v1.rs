//! Legacy v1 telemetry adapter for reserved `telemetry.*` WebSocket frames.

use std::time::Duration;

use serde_json::Value;
use tokio::time::Instant;

use crate::codec::{AgentWsFrame, ReservedFrame};

#[derive(Default)]
pub struct Collector {
    last_sample: Option<Instant>,
    last_inspection: Option<Instant>,
}

impl Collector {
    pub async fn reply(&mut self, frame: ReservedFrame) -> Option<AgentWsFrame> {
        let response = match frame.frame_type.as_str() {
            "telemetry.subscribe" if frame.payload["enabled"] == true => "telemetry.sample",
            "telemetry.inspect" => "telemetry.snapshot",
            _ => return None,
        };
        let id = frame.payload["requestId"].as_str()?.to_owned();
        if id.len() != 36
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
        {
            return None;
        }
        let last_request = if response == "telemetry.sample" {
            &mut self.last_sample
        } else {
            &mut self.last_inspection
        };
        if last_request.is_some_and(|time| time.elapsed() < Duration::from_secs(1)) {
            return None;
        }
        *last_request = Some(Instant::now());
        let mut payload = tokio::task::spawn_blocking(move || {
            let linux = blossom_telemetry::Linux;
            if response == "telemetry.sample" {
                serde_json::to_value(blossom_telemetry::sample(&linux))
            } else {
                serde_json::to_value(blossom_telemetry::inspect(&linux))
            }
        })
        .await
        .ok()?
        .ok()?;
        payload["requestId"] = Value::String(id);
        AgentWsFrame::new(response, payload).ok()
    }
}
