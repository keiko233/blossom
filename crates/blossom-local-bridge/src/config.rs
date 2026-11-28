//! `server-agent local-bridge` configuration (`LOCAL_BRIDGE_*`).
//!
//! The bridge runs on an admin workstation. It binds only to `127.0.0.1` or
//! `::1`, pins the control plane's ticket-signing key, accepts exactly one
//! browser origin, and generates a fresh launch secret on every start.
//! Startup fails closed when another mode's environment is present.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};

/// Environment prefixes that belong to other `server-agent` modes.
const FOREIGN_ENV_PREFIXES: &[&str] = &["AGENT_", "GATEWAY_"];

/// Command-line surface of `server-agent local-bridge`. Every flag mirrors a
/// `LOCAL_BRIDGE_*` environment variable.
#[derive(clap::Args)]
pub struct LocalBridgeArgs {
    /// Loopback address to bind: `127.0.0.1:<port>` or `[::1]:<port>`.
    #[arg(long, env = "LOCAL_BRIDGE_LISTEN", default_value = "127.0.0.1:47022")]
    pub listen: SocketAddr,

    /// The control plane's Ed25519 ticket-signing public key (32 raw bytes,
    /// base64 or base64url).
    #[arg(long, env = "LOCAL_BRIDGE_CONTROL_PLANE_PUBLIC_KEY")]
    pub control_plane_public_key: String,

    /// The exact Blossom admin origin, e.g. `https://blossom.example.com`.
    #[arg(long, env = "LOCAL_BRIDGE_ALLOWED_ORIGIN")]
    pub allowed_origin: String,

    /// Target ports a ticket may name (comma-separated).
    #[arg(
        long,
        env = "LOCAL_BRIDGE_ALLOWED_PORTS",
        value_delimiter = ',',
        default_value = "22"
    )]
    pub allowed_ports: Vec<u16>,

    /// Log level: trace, debug, info, warn, or error.
    #[arg(long, env = "LOCAL_BRIDGE_LOG_LEVEL", default_value = "info")]
    pub log_level: String,
}

/// The per-launch secret the browser must present. It never prints through
/// `Debug` and is compared in constant time.
pub(crate) struct LaunchSecret(String);

impl LaunchSecret {
    /// Generates 32 random bytes from the OS CSPRNG.
    pub(crate) fn generate() -> Result<Self, ConfigError> {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| ConfigError::Randomness)?;
        Ok(Self(URL_SAFE_NO_PAD.encode(bytes)))
    }

    /// The value to hand to the operator once, at startup.
    #[must_use]
    pub(crate) fn expose(&self) -> &str {
        &self.0
    }

    #[must_use]
    pub(crate) fn matches(&self, candidate: &str) -> bool {
        let (expected, candidate) = (self.0.as_bytes(), candidate.as_bytes());
        expected.len() == candidate.len()
            && expected
                .iter()
                .zip(candidate)
                .fold(0u8, |difference, (a, b)| difference | (a ^ b))
                == 0
    }
}

impl fmt::Debug for LaunchSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LaunchSecret(<redacted>)")
    }
}

/// Validated bridge configuration.
#[derive(Debug)]
pub(crate) struct LocalBridgeConfig {
    pub listen: SocketAddr,
    pub control_plane_public_key: [u8; 32],
    pub allowed_origin: String,
    pub allowed_ports: Vec<u16>,
    pub launch_secret: LaunchSecret,
}

/// Why the bridge refused to start.
#[derive(Debug, thiserror::Error)]
pub(crate) enum ConfigError {
    #[error(
        "environment variable {0} belongs to another server-agent mode; the local bridge reads only LOCAL_BRIDGE_*"
    )]
    ForeignEnvironment(String),
    #[error("--listen must be 127.0.0.1:<port> or [::1]:<port> with a non-zero port")]
    NotLoopback,
    #[error("--control-plane-public-key must be a 32-byte Ed25519 key in base64 or base64url")]
    InvalidPublicKey,
    #[error("--allowed-origin must be an exact `scheme://host[:port]` origin")]
    InvalidOrigin,
    #[error("--allowed-ports must list non-zero ports")]
    InvalidPorts,
    #[error("the OS random number generator failed")]
    Randomness,
}

impl LocalBridgeConfig {
    /// Validates `args` against the variable names of the process
    /// environment and generates the launch secret.
    pub(crate) fn from_args<I>(args: LocalBridgeArgs, environment: I) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = String>,
    {
        for name in environment {
            if FOREIGN_ENV_PREFIXES
                .iter()
                .any(|prefix| name.starts_with(prefix))
            {
                return Err(ConfigError::ForeignEnvironment(name));
            }
        }
        let loopback = matches!(
            args.listen.ip(),
            IpAddr::V4(ip) if ip == Ipv4Addr::LOCALHOST
        ) || matches!(args.listen.ip(), IpAddr::V6(ip) if ip == Ipv6Addr::LOCALHOST);
        if !loopback || args.listen.port() == 0 {
            return Err(ConfigError::NotLoopback);
        }
        let allowed_origin = args.allowed_origin.trim().to_string();
        if !is_serialized_origin(&allowed_origin) {
            return Err(ConfigError::InvalidOrigin);
        }
        if args.allowed_ports.is_empty() || args.allowed_ports.contains(&0) {
            return Err(ConfigError::InvalidPorts);
        }
        Ok(Self {
            listen: args.listen,
            control_plane_public_key: parse_ed25519_key(&args.control_plane_public_key)
                .ok_or(ConfigError::InvalidPublicKey)?,
            allowed_origin,
            allowed_ports: args.allowed_ports,
            launch_secret: LaunchSecret::generate()?,
        })
    }
}

fn is_serialized_origin(origin: &str) -> bool {
    let Ok(uri) = origin.parse::<http::Uri>() else {
        return false;
    };
    matches!(uri.scheme_str(), Some("http" | "https"))
        && uri.authority().is_some_and(|authority| {
            !authority.as_str().contains('@') && !authority.host().is_empty()
        })
        // `http::Uri` reports an implied `/` path; the raw value has none.
        && uri.path() == "/"
        && uri.query().is_none()
        && origin == origin.to_ascii_lowercase()
        && !origin.ends_with('/')
}

fn parse_ed25519_key(value: &str) -> Option<[u8; 32]> {
    let value = value.trim();
    let bytes = URL_SAFE_NO_PAD
        .decode(value.trim_end_matches('='))
        .or_else(|_| STANDARD.decode(value))
        .ok()?;
    bytes.try_into().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct Harness {
        #[command(flatten)]
        args: LocalBridgeArgs,
    }

    const KEY: &str = "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg";

    fn args(overrides: &[&str]) -> LocalBridgeArgs {
        let baseline = [
            ("--control-plane-public-key", KEY),
            ("--allowed-origin", "https://blossom.example.com"),
        ];
        let mut argv = vec!["local-bridge"];
        for (flag, value) in baseline {
            if !overrides.contains(&flag) {
                argv.extend([flag, value]);
            }
        }
        argv.extend_from_slice(overrides);
        Harness::try_parse_from(argv).expect("arguments parse").args
    }

    #[test]
    fn defaults_bind_loopback_with_port_22_only() {
        let config = LocalBridgeConfig::from_args(args(&[]), Vec::new()).unwrap();
        assert_eq!(config.listen, "127.0.0.1:47022".parse().unwrap());
        assert_eq!(config.allowed_ports, vec![22]);
        assert_eq!(config.launch_secret.expose().len(), 43);
        assert!(!format!("{config:?}").contains(config.launch_secret.expose()));
    }

    #[test]
    fn non_loopback_listeners_are_refused() {
        for listen in [
            "0.0.0.0:47022",
            "192.168.1.5:47022",
            "[::]:47022",
            "127.0.0.2:47022",
            "127.0.0.1:0",
        ] {
            assert!(
                matches!(
                    LocalBridgeConfig::from_args(args(&["--listen", listen]), Vec::new()),
                    Err(ConfigError::NotLoopback)
                ),
                "{listen}"
            );
        }
        assert!(
            LocalBridgeConfig::from_args(args(&["--listen", "[::1]:47022"]), Vec::new()).is_ok()
        );
    }

    #[test]
    fn foreign_mode_environment_fails_closed() {
        for name in ["AGENT_URL", "GATEWAY_TOKEN"] {
            assert!(matches!(
                LocalBridgeConfig::from_args(args(&[]), vec!["HOME".to_string(), name.to_string()]),
                Err(ConfigError::ForeignEnvironment(found)) if found == name
            ));
        }
    }

    #[test]
    fn origin_key_and_ports_are_validated() {
        assert!(matches!(
            LocalBridgeConfig::from_args(
                args(&["--allowed-origin", "https://blossom.example.com/"]),
                Vec::new()
            ),
            Err(ConfigError::InvalidOrigin)
        ));
        assert!(matches!(
            LocalBridgeConfig::from_args(
                args(&["--control-plane-public-key", "c2hvcnQ"]),
                Vec::new()
            ),
            Err(ConfigError::InvalidPublicKey)
        ));
        assert!(matches!(
            LocalBridgeConfig::from_args(args(&["--allowed-ports", "22,0"]), Vec::new()),
            Err(ConfigError::InvalidPorts)
        ));
    }

    #[test]
    fn launch_secrets_are_unique_and_compared_exactly() {
        let first = LaunchSecret::generate().unwrap();
        let second = LaunchSecret::generate().unwrap();
        assert_ne!(first.expose(), second.expose());
        assert!(first.matches(first.expose()));
        assert!(!first.matches(second.expose()));
        assert!(!first.matches(""));
    }
}
