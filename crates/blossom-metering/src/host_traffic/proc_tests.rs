use super::proc::{parse_boot_id, parse_net_dev, parse_route};

/// A realistic kernel-shaped sample with both `name:  value` and `name:value`
/// spacing plus the interfaces the classification rules care about.
const NET_DEV_SAMPLE: &str = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 12345     100    0    0    0     0          0         0     54321     100    0    0    0     0       0          0
  eth0:9876543210 1000    0    0    0     0          0         0 1234567890    1000    0    0    0     0       0          0
docker0:      111       1    0    0    0     0          0         0       222       1    0    0    0     0       0          0
 veth123:1 2 0 0 0 0 0 0 3 2 0 0 0 0 0 0
    wg0: 3 4 0 0 0 0 0 0 5 4 0 0 0 0 0 0
";

#[test]
fn parses_net_dev_headers_spacing_and_u64_values() {
    let parsed = parse_net_dev(NET_DEV_SAMPLE);
    assert_eq!(parsed.skipped_lines, 0);
    assert_eq!(parsed.interfaces.len(), 5);
    assert_eq!(parsed.interfaces[0].name, "lo");
    assert_eq!(
        (parsed.interfaces[0].rx_bytes, parsed.interfaces[0].tx_bytes),
        (12_345, 54_321)
    );
    assert_eq!(parsed.interfaces[1].name, "eth0");
    assert_eq!(
        (parsed.interfaces[1].rx_bytes, parsed.interfaces[1].tx_bytes),
        (9_876_543_210, 1_234_567_890)
    );
    assert_eq!(parsed.interfaces[2].name, "docker0");
    assert_eq!(parsed.interfaces[3].name, "veth123");
    assert_eq!(parsed.interfaces[4].name, "wg0");
}

#[test]
fn parses_maximum_u64_counters() {
    let text = "eth0:18446744073709551615 0 0 0 0 0 0 0 18446744073709551615 0 0 0 0 0 0 0\n";
    let parsed = parse_net_dev(text);
    assert_eq!(parsed.skipped_lines, 0);
    assert_eq!(parsed.interfaces[0].rx_bytes, u64::MAX);
    assert_eq!(parsed.interfaces[0].tx_bytes, u64::MAX);
}

#[test]
fn parses_interface_names_that_contain_a_colon() {
    let text = "eth0:1: 7 0 0 0 0 0 0 0 9 0 0 0 0 0 0 0\n";
    let parsed = parse_net_dev(text);
    assert_eq!(parsed.skipped_lines, 0);
    assert_eq!(parsed.interfaces[0].name, "eth0:1");
    assert_eq!(
        (parsed.interfaces[0].rx_bytes, parsed.interfaces[0].tx_bytes),
        (7, 9)
    );
}

#[test]
fn skips_and_counts_malformed_net_dev_lines() {
    let text = "\
Inter-|   Receive | Transmit
 face |bytes | bytes
garbage without a colon
eth1: 12 34
eth2: nope 0 0 0 0 0 0 0 9 0 0 0 0 0 0 0
eth3: 1 0 0 0 0 0 0 0 18446744073709551616 0 0 0 0 0 0 0
eth4: 1 2 3 4 5 6 7 8 9
";
    let parsed = parse_net_dev(text);
    assert_eq!(parsed.skipped_lines, 4);
    assert_eq!(parsed.interfaces.len(), 1);
    assert_eq!(parsed.interfaces[0].name, "eth4");
    assert_eq!(
        (parsed.interfaces[0].rx_bytes, parsed.interfaces[0].tx_bytes),
        (1, 9)
    );
}

#[test]
fn empty_net_dev_is_not_an_error() {
    assert_eq!(parse_net_dev("").skipped_lines, 0);
    assert!(parse_net_dev("").interfaces.is_empty());
}

const ROUTE_HEADER: &str =
    "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n";

#[test]
fn picks_lowest_metric_default_route() {
    let text = format!(
        "{ROUTE_HEADER}\
eth0\t00000000\t0100000A\t0003\t0\t0\t200\t00000000\t0\t0\t0\n\
eth1\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
eth2\t00000001\t0100000A\t0003\t0\t0\t1\t00000000\t0\t0\t0\n"
    );
    let parsed = parse_route(&text);
    assert_eq!(parsed.skipped_lines, 0);
    assert_eq!(parsed.interface.as_deref(), Some("eth1"));
}

#[test]
fn default_route_ties_break_by_interface_name() {
    let text = format!(
        "{ROUTE_HEADER}\
eth9\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
eth1\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n"
    );
    assert_eq!(parse_route(&text).interface.as_deref(), Some("eth1"));
}

#[test]
fn ignores_down_default_routes_and_counts_malformed_rows() {
    let text = format!(
        "{ROUTE_HEADER}\
eth0\t00000000\t0100000A\t0002\t0\t0\t1\t00000000\t0\t0\t0\n\
short row\n\
eth3\t00000000\t0100000A\tzzzz\t0\t0\t1\t00000000\t0\t0\t0\n\
eth4\t00000000\t0100000A\t0003\t0\t0\tnot-a-metric\t00000000\t0\t0\t0\n"
    );
    let parsed = parse_route(&text);
    assert_eq!(parsed.interface, None);
    assert_eq!(parsed.skipped_lines, 3);
}

#[test]
fn route_with_no_default_route_is_none() {
    let text = format!(
        "{ROUTE_HEADER}\
eth0\t00000001\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n"
    );
    assert_eq!(parse_route(&text).interface, None);
}

#[test]
fn boot_id_is_trimmed_and_bounded() {
    assert_eq!(parse_boot_id("  abc-123\n").unwrap(), "abc-123");
    assert!(parse_boot_id("   \n").is_err());
    assert!(parse_boot_id(&"a".repeat(129)).is_err());
    assert!(parse_boot_id("has space").is_err());
}
