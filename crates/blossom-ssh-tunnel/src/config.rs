//! `jump_agent` tunnel configuration (`AGENT_SSH_JUMP_*`).
//!
//! Tunnels are off unless `AGENT_SSH_JUMP_ENABLED=true`. When they are off,
//! nothing else here is validated and the agent never advertises
//! `ssh-tunnel-v1`.

use std::time::Duration;

use crate::ssrf::{Cidr, TargetPolicy};
use crate::wire;

/// Default concurrent tunnels per agent.
pub const DEFAULT_MAX_TUNNELS: u8 = 4;
/// Hard ceiling on concurrent tunnels per agent.
pub const MAX_TUNNELS_CAP: u8 = 16;
/// A tunnel with no payload in either direction for this long is closed.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// A tunnel is closed this long after it became ready, active or not.
pub const MAX_LIFETIME: Duration = Duration::from_secs(3600);
/// Deadline for the data-plane WebSocket upgrade.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Agent flags for `jump_agent` tunnels. Every flag mirrors an
/// `AGENT_SSH_JUMP_*` environment variable.
#[derive(clap::Args, Debug, Clone)]
pub struct SshJumpArgs {
    /// Let the control plane open `jump_agent` SSH tunnels through this agent
    /// and advertise `ssh-tunnel-v1`. Off by default.
    #[arg(
        long,
        default_value_t = false,
        num_args = 0..=1,
        default_missing_value = "true",
        env = "AGENT_SSH_JUMP_ENABLED",
        value_parser = clap::builder::BoolishValueParser::new()
    )]
    pub ssh_jump_enabled: bool,

    /// Private CIDRs tunnel targets may resolve to (comma-separated). Public
    /// addresses are always allowed; loopback, link-local, and NAT64 never.
    #[arg(long, env = "AGENT_SSH_JUMP_ALLOW_CIDRS", value_delimiter = ',')]
    pub ssh_jump_allow_cidrs: Vec<String>,

    /// Target ports tunnels may dial (comma-separated).
    #[arg(
        long,
        env = "AGENT_SSH_JUMP_ALLOW_PORTS",
        value_delimiter = ',',
        default_values_t = [22u16],
        value_parser = clap::value_parser!(u16).range(1..)
    )]
    pub ssh_jump_allow_ports: Vec<u16>,

    /// Maximum concurrent tunnels (1-16).
    #[arg(
        long,
        env = "AGENT_SSH_JUMP_MAX_TUNNELS",
        default_value_t = DEFAULT_MAX_TUNNELS,
        value_parser = clap::value_parser!(u8).range(1..=i64::from(MAX_TUNNELS_CAP))
    )]
    pub ssh_jump_max_tunnels: u8,
}

/// Why tunnel configuration was refused at startup.
#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("--ssh-jump-allow-cidrs: {0}")]
    Cidr(String),
    #[error("--ssh-jump-allow-ports must name at least one port")]
    NoPorts,
    #[error("--ssh-jump-max-tunnels must be between 1 and {MAX_TUNNELS_CAP}")]
    MaxTunnels,
    #[error("cannot derive the tunnel data-plane URL: {0}")]
    Url(String),
}

/// Validated tunnel configuration.
#[derive(Debug, Clone)]
pub struct TunnelConfig {
    pub(crate) url: String,
    pub(crate) policy: TargetPolicy,
    pub(crate) ports: Vec<u16>,
    pub(crate) max_tunnels: usize,
    pub(crate) idle_timeout: Duration,
    pub(crate) max_lifetime: Duration,
    pub(crate) connect_timeout: Duration,
}

impl TunnelConfig {
    /// Validates `args` against the agent's `/api` base URL. Returns `None`
    /// when tunnels are disabled.
    pub fn from_args(args: &SshJumpArgs, base_url: &str) -> Result<Option<Self>, ConfigError> {
        if !args.ssh_jump_enabled {
            return Ok(None);
        }
        let allow = args
            .ssh_jump_allow_cidrs
            .iter()
            .map(|cidr| cidr.trim())
            .filter(|cidr| !cidr.is_empty())
            .map(str::parse::<Cidr>)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| ConfigError::Cidr(error.to_string()))?;
        let mut ports = args.ssh_jump_allow_ports.clone();
        ports.sort_unstable();
        ports.dedup();
        ports.retain(|port| *port != 0);
        if ports.is_empty() {
            return Err(ConfigError::NoPorts);
        }
        if args.ssh_jump_max_tunnels == 0 || args.ssh_jump_max_tunnels > MAX_TUNNELS_CAP {
            return Err(ConfigError::MaxTunnels);
        }
        Ok(Some(Self {
            url: wire::tunnel_ws_url(base_url).map_err(ConfigError::Url)?,
            policy: TargetPolicy::new(allow),
            ports,
            max_tunnels: usize::from(args.ssh_jump_max_tunnels),
            idle_timeout: IDLE_TIMEOUT,
            max_lifetime: MAX_LIFETIME,
            connect_timeout: CONNECT_TIMEOUT,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct Harness {
        #[command(flatten)]
        jump: SshJumpArgs,
    }

    fn parse(argv: &[&str]) -> Result<SshJumpArgs, clap::Error> {
        let mut full = vec!["test"];
        full.extend_from_slice(argv);
        Harness::try_parse_from(full).map(|harness| harness.jump)
    }

    #[test]
    fn tunnels_are_disabled_by_default_and_skip_validation() {
        let args = parse(&["--ssh-jump-allow-cidrs", "not-a-cidr"]).unwrap();
        assert!(!args.ssh_jump_enabled);
        assert_eq!(args.ssh_jump_allow_ports, vec![22]);
        assert_eq!(args.ssh_jump_max_tunnels, DEFAULT_MAX_TUNNELS);
        assert!(
            TunnelConfig::from_args(&args, "https://panel.example.com/api")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn enabled_tunnels_validate_cidrs_ports_and_url() {
        let args = parse(&[
            "--ssh-jump-enabled",
            "--ssh-jump-allow-cidrs",
            "10.0.0.0/8, ,100.64.0.0/10",
            "--ssh-jump-allow-ports",
            "2222,22,22",
            "--ssh-jump-max-tunnels",
            "16",
        ])
        .unwrap();
        let config = TunnelConfig::from_args(&args, "https://panel.example.com/api")
            .unwrap()
            .expect("enabled");
        assert_eq!(config.ports, vec![22, 2222]);
        assert_eq!(config.max_tunnels, 16);
        assert_eq!(config.url, "wss://panel.example.com/api/agent/tunnel/ws");
        assert_eq!(config.idle_timeout, Duration::from_secs(300));
        assert_eq!(config.max_lifetime, Duration::from_secs(3600));
        assert!(config.policy.check("10.1.2.3".parse().unwrap()).is_ok());
        assert!(config.policy.check("192.168.1.1".parse().unwrap()).is_err());

        let bad = parse(&["--ssh-jump-enabled", "--ssh-jump-allow-cidrs", "10.0.0.1/8"]).unwrap();
        assert!(matches!(
            TunnelConfig::from_args(&bad, "https://panel.example.com/api"),
            Err(ConfigError::Cidr(_))
        ));
    }

    #[test]
    fn the_concurrency_cap_cannot_exceed_sixteen() {
        assert!(parse(&["--ssh-jump-max-tunnels", "17"]).is_err());
        assert!(parse(&["--ssh-jump-max-tunnels", "0"]).is_err());
        assert!(parse(&["--ssh-jump-allow-ports", "0"]).is_err());
    }
}
