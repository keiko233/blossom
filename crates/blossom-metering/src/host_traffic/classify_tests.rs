use super::classify::{
    classify_interfaces, is_default_physical, is_noise, is_valid_interface_name,
};
use super::proc::RawCounters;

fn raw(name: &str, rx_bytes: u64, tx_bytes: u64) -> RawCounters {
    RawCounters {
        name: name.to_string(),
        rx_bytes,
        tx_bytes,
    }
}

#[test]
fn noise_prefixes_are_never_classified() {
    for name in ["lo", "veth0", "vethabc", "cali123", "cali", "lxcbr0", "lxc"] {
        assert!(is_noise(name), "{name}");
    }
    for name in ["eth0", "docker0", "wg0", "tun0", "br-abc"] {
        assert!(!is_noise(name), "{name}");
    }
    let classified = classify_interfaces(
        vec![
            raw("lo", 1, 1),
            raw("veth0", 2, 2),
            raw("cali123", 3, 3),
            raw("lxcbr0", 4, 4),
            raw("eth0", 5, 5),
        ],
        None,
        |_| true,
    );
    assert_eq!(classified.interfaces.len(), 1);
    assert_eq!(classified.interfaces[0].name, "eth0");
}

#[test]
fn every_virtual_prefix_is_never_default_physical() {
    let prefixes = [
        "docker",
        "br-",
        "virbr",
        "cni",
        "flannel",
        "tun",
        "tap",
        "wg",
        "tailscale",
        "singtun",
        "vmnet",
        "zt",
        "kube",
        "dummy",
    ];
    for prefix in prefixes {
        let with_device = format!("{prefix}0");
        assert!(
            !is_default_physical(&with_device, None, true),
            "{with_device} must not be default-physical despite a device link"
        );
        assert!(
            !is_default_physical(&with_device, Some(&with_device), false),
            "{with_device} must not be default-physical even as the default route"
        );
    }
    assert!(is_default_physical("eth0", None, true));
    assert!(is_default_physical("eth1", Some("eth1"), false));
    assert!(!is_default_physical("eth2", None, false));
}

#[test]
fn classifies_device_links_and_default_route_without_noise() {
    let classified = classify_interfaces(
        vec![
            raw("eth2", 20, 21),
            raw("eth1", 10, 11),
            raw("lo", 1, 1),
            raw("eth0", 5, 6),
            raw("docker0", 7, 8),
        ],
        Some("eth1"),
        |name| name == "eth0",
    );
    assert_eq!(classified.skipped_invalid, 0);
    let names: Vec<&str> = classified
        .interfaces
        .iter()
        .map(|interface| interface.name.as_str())
        .collect();
    // Default-physical first, then everything else by name.
    assert_eq!(names, vec!["eth0", "eth1", "docker0", "eth2"]);
    assert!(classified.interfaces[0].is_default_physical);
    assert!(classified.interfaces[1].is_default_physical);
    assert!(!classified.interfaces[2].is_default_physical);
    assert!(!classified.interfaces[3].is_default_physical);
}

#[test]
fn sorts_default_physical_by_name_then_others_by_name() {
    let classified = classify_interfaces(
        vec![
            raw("zeta", 1, 1),
            raw("alpha", 1, 1),
            raw("eth1", 1, 1),
            raw("eth0", 1, 1),
        ],
        None,
        |name| name == "eth0" || name == "eth1",
    );
    let names: Vec<&str> = classified
        .interfaces
        .iter()
        .map(|interface| interface.name.as_str())
        .collect();
    assert_eq!(names, vec!["eth0", "eth1", "alpha", "zeta"]);
}

#[test]
fn invalid_wire_names_are_skipped_and_counted() {
    assert!(is_valid_interface_name("eth0.100"));
    assert!(is_valid_interface_name("br-abc_1@2"));
    assert!(!is_valid_interface_name(""));
    assert!(!is_valid_interface_name("name with space"));
    assert!(!is_valid_interface_name("a/b"));
    assert!(!is_valid_interface_name(&"a".repeat(16)));
    let classified =
        classify_interfaces(vec![raw("eth0", 1, 1), raw("bad/name", 2, 2)], None, |_| {
            false
        });
    assert_eq!(classified.skipped_invalid, 1);
    assert_eq!(classified.interfaces.len(), 1);
}
