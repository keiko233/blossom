//! Interface noise filtering and default-physical classification.

#[cfg(target_os = "linux")]
use std::path::Path;

use super::proc::{HostProbeError, RawCounters};

/// Prefixes that are virtual plumbing even when they have a device link.
const VIRTUAL_PREFIXES: [&str; 14] = [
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

/// One non-noise interface with its classification and raw counters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ClassifiedInterface {
    pub(super) name: String,
    pub(super) rx_bytes: u64,
    pub(super) tx_bytes: u64,
    pub(super) is_default_physical: bool,
}

/// Classified interfaces plus the number of names rejected by the wire grammar.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct ClassifiedSet {
    pub(super) interfaces: Vec<ClassifiedInterface>,
    pub(super) skipped_invalid: usize,
}

/// The wire contract allows `[A-Za-z0-9._:@-]{1,15}` for interface names.
pub(super) fn is_valid_interface_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 15
        && name.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'@' | b'-')
        })
}

/// Loopback and container/virtual interfaces that are never reported.
pub(super) fn is_noise(name: &str) -> bool {
    name == "lo" || name.starts_with("veth") || name.starts_with("cali") || name.starts_with("lxc")
}

fn is_virtual_name(name: &str) -> bool {
    VIRTUAL_PREFIXES
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

/// `(has /sys/class/net/<name>/device OR is the default-route interface) AND
/// name does not start with a virtual prefix`.
pub(super) fn is_default_physical(
    name: &str,
    default_route: Option<&str>,
    has_device_link: bool,
) -> bool {
    (has_device_link || default_route == Some(name)) && !is_virtual_name(name)
}

/// Filters noise and invalid names, classifies default-physical status, and
/// sorts by `(isDefaultPhysical desc, name asc)` as the wire contract requires.
pub(super) fn classify_interfaces<F>(
    counters: Vec<RawCounters>,
    default_route: Option<&str>,
    mut has_device_link: F,
) -> ClassifiedSet
where
    F: FnMut(&str) -> bool,
{
    let mut classified = ClassifiedSet::default();
    for counter in counters {
        if !is_valid_interface_name(&counter.name) {
            classified.skipped_invalid += 1;
            continue;
        }
        if is_noise(&counter.name) {
            continue;
        }
        let physical =
            is_default_physical(&counter.name, default_route, has_device_link(&counter.name));
        classified.interfaces.push(ClassifiedInterface {
            name: counter.name,
            rx_bytes: counter.rx_bytes,
            tx_bytes: counter.tx_bytes,
            is_default_physical: physical,
        });
    }
    classified.interfaces.sort_by(|left, right| {
        right
            .is_default_physical
            .cmp(&left.is_default_physical)
            .then_with(|| left.name.cmp(&right.name))
    });
    classified
}

/// The host boundary used by the collector. Tests inject deterministic fakes;
/// [`LinuxHostProbe`] is the only real implementation.
pub trait HostProbe: Send + Sync {
    /// Whether this probe's platform supports the collector.
    fn supported() -> bool
    where
        Self: Sized,
    {
        true
    }

    fn read_net_dev(&self) -> Result<String, HostProbeError>;
    fn read_route(&self) -> Result<String, HostProbeError>;
    fn read_boot_id(&self) -> Result<String, HostProbeError>;
    fn has_device_link(&self, name: &str) -> bool;
}

/// Real procfs/sysfs reader for Linux hosts.
#[cfg(target_os = "linux")]
#[derive(Debug, Default, Clone, Copy)]
pub struct LinuxHostProbe;

#[cfg(target_os = "linux")]
impl LinuxHostProbe {
    #[must_use]
    pub fn supported() -> bool {
        true
    }
}

#[cfg(target_os = "linux")]
impl HostProbe for LinuxHostProbe {
    fn read_net_dev(&self) -> Result<String, HostProbeError> {
        read_proc("/proc/net/dev")
    }

    fn read_route(&self) -> Result<String, HostProbeError> {
        read_proc("/proc/net/route")
    }

    fn read_boot_id(&self) -> Result<String, HostProbeError> {
        let text = read_proc("/proc/sys/kernel/random/boot_id")?;
        super::proc::parse_boot_id(&text)
    }

    fn has_device_link(&self, name: &str) -> bool {
        is_valid_interface_name(name)
            && Path::new("/sys/class/net")
                .join(name)
                .join("device")
                .exists()
    }
}

#[cfg(target_os = "linux")]
fn read_proc(path: &'static str) -> Result<String, HostProbeError> {
    std::fs::read_to_string(path).map_err(|source| HostProbeError::Io { path, source })
}

/// Inert probe for Windows and macOS builds. The collector detects the lack of
/// support before calling any reader.
#[derive(Debug, Default, Clone, Copy)]
pub struct UnsupportedHostProbe;

impl UnsupportedHostProbe {
    #[must_use]
    pub fn supported() -> bool {
        false
    }
}

impl HostProbe for UnsupportedHostProbe {
    fn supported() -> bool {
        false
    }

    fn read_net_dev(&self) -> Result<String, HostProbeError> {
        Err(HostProbeError::Unsupported)
    }

    fn read_route(&self) -> Result<String, HostProbeError> {
        Err(HostProbeError::Unsupported)
    }

    fn read_boot_id(&self) -> Result<String, HostProbeError> {
        Err(HostProbeError::Unsupported)
    }

    fn has_device_link(&self, _name: &str) -> bool {
        false
    }
}
