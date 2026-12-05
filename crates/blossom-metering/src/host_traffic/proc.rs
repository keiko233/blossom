//! Parsers for the Linux procfs files the host collector reads.
//!
//! The parsers are pure and tolerant: kernel header lines are ignored and
//! malformed rows are skipped and counted so the caller can emit a single
//! warning. No parser panics on arbitrary input.

use std::io;

/// One row of `/proc/net/dev`, reduced to the two byte counters the wire
/// contract carries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RawCounters {
    pub(super) name: String,
    pub(super) rx_bytes: u64,
    pub(super) tx_bytes: u64,
}

/// Parsed `/proc/net/dev` contents plus the number of malformed lines.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct NetDevParse {
    pub(super) interfaces: Vec<RawCounters>,
    pub(super) skipped_lines: usize,
}

/// The selected default-route interface and the number of malformed rows.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct RouteParse {
    pub(super) interface: Option<String>,
    pub(super) skipped_lines: usize,
}

/// Parses `/proc/net/dev`. The first two kernel header lines contain `|` and
/// are ignored; any other line without a valid `name: rx ... tx ...` shape is
/// counted as malformed.
pub(super) fn parse_net_dev(text: &str) -> NetDevParse {
    let mut parsed = NetDevParse::default();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.contains('|') {
            continue;
        }
        let Some((name, counters)) = line.rsplit_once(':') else {
            parsed.skipped_lines += 1;
            continue;
        };
        let name = name.trim();
        let values: Vec<&str> = counters.split_whitespace().collect();
        // Receive bytes is field 0, transmit bytes field 8. Requiring all nine
        // fields also rejects truncated rows instead of guessing.
        if name.is_empty() || values.len() < 9 {
            parsed.skipped_lines += 1;
            continue;
        }
        let (Some(rx_bytes), Some(tx_bytes)) =
            (values[0].parse::<u64>().ok(), values[8].parse::<u64>().ok())
        else {
            parsed.skipped_lines += 1;
            continue;
        };
        parsed.interfaces.push(RawCounters {
            name: name.to_string(),
            rx_bytes,
            tx_bytes,
        });
    }
    parsed
}

/// Parses `/proc/net/route` and returns the interface of the default route
/// (Destination `00000000` with `RTF_UP`) with the lowest metric. Equal
/// metrics are resolved by interface name ascending.
pub(super) fn parse_route(text: &str) -> RouteParse {
    const RTF_UP: u32 = 0x1;
    let mut parsed = RouteParse::default();
    let mut best: Option<(u64, String)> = None;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields[0].eq_ignore_ascii_case("iface") {
            continue;
        }
        if fields.len() < 8 {
            parsed.skipped_lines += 1;
            continue;
        }
        let (Some(flags), Ok(metric)) = (
            u32::from_str_radix(fields[3], 16).ok(),
            fields[6].parse::<u64>(),
        ) else {
            parsed.skipped_lines += 1;
            continue;
        };
        if !fields[1].eq_ignore_ascii_case("00000000") || flags & RTF_UP == 0 {
            continue;
        }
        let candidate = (metric, fields[0].to_string());
        if best.as_ref().is_none_or(|(current_metric, current_name)| {
            candidate.0 < *current_metric
                || (candidate.0 == *current_metric && candidate.1 < *current_name)
        }) {
            best = Some(candidate);
        }
    }
    parsed.interface = best.map(|(_, name)| name);
    parsed
}

/// Validates the contents of `/proc/sys/kernel/random/boot_id` after trimming
/// surrounding whitespace. The wire contract bounds it to 1..=128 characters.
pub(super) fn parse_boot_id(text: &str) -> Result<String, HostProbeError> {
    let value = text.trim();
    if value.is_empty() || value.len() > 128 || !value.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(HostProbeError::InvalidBootId);
    }
    Ok(value.to_string())
}

/// Why a host probe could not read the kernel view it needs.
#[derive(Debug)]
pub enum HostProbeError {
    Io {
        path: &'static str,
        source: io::Error,
    },
    InvalidBootId,
    Unsupported,
}

impl std::fmt::Display for HostProbeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io { path, source } => write!(formatter, "cannot read {path}: {source}"),
            Self::InvalidBootId => formatter.write_str("kernel boot id is empty or malformed"),
            Self::Unsupported => {
                formatter.write_str("host traffic collection is not supported on this platform")
            }
        }
    }
}

impl std::error::Error for HostProbeError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io { source, .. } => Some(source),
            Self::InvalidBootId | Self::Unsupported => None,
        }
    }
}
