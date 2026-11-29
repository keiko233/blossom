//! `server-agent gateway` configuration (`GATEWAY_*`).
//!
//! The gateway is a separate principal from the proxy agent. Startup fails
//! closed when another mode's environment (`AGENT_*`, `LOCAL_BRIDGE_*`) is
//! present, when an agent credential file is readable by this UID, or when a
//! plaintext listener would be reachable off the host.

use std::fmt;
use std::fs::File;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use reqwest::Url;
use zeroize::Zeroizing;

use crate::ssrf::{Cidr, CidrError, TargetPolicy};
use crate::ticket::{OriginAllowlist, OriginError};

/// Environment prefixes that belong to other `server-agent` modes.
const FOREIGN_ENV_PREFIXES: &[&str] = &["AGENT_", "LOCAL_BRIDGE_"];

/// Agent credential files the installer and container write by default.
const DEFAULT_AGENT_CREDENTIAL_FILES: &[&str] = &[
    "/etc/blossom-agent/credentials.json",
    "/var/lib/blossom-agent/credentials.json",
];

/// Command-line surface of `server-agent gateway`. Every flag mirrors a
/// `GATEWAY_*` environment variable.
#[derive(clap::Args)]
pub struct GatewayArgs {
    /// Address the browser-facing WebSocket server binds. Without
    /// `--tls-cert`/`--tls-key` it must be a loopback address behind a
    /// TLS-terminating reverse proxy.
    #[arg(long, env = "GATEWAY_LISTEN", default_value = "127.0.0.1:8022")]
    pub listen: SocketAddr,

    /// PEM certificate chain for serving `wss://` directly.
    #[arg(long, env = "GATEWAY_TLS_CERT", requires = "tls_key")]
    pub tls_cert: Option<PathBuf>,

    /// PEM private key for `--tls-cert`.
    #[arg(long, env = "GATEWAY_TLS_KEY", requires = "tls_cert")]
    pub tls_key: Option<PathBuf>,

    /// This gateway's registered identifier; session tickets must carry it
    /// as their audience.
    #[arg(long, env = "GATEWAY_ID")]
    pub gateway_id: String,

    /// Base URL of the Blossom API, including the `/api` prefix.
    #[arg(long, env = "GATEWAY_CONTROL_PLANE_URL")]
    pub control_plane_url: String,

    /// Gateway bearer credential (never the agent token).
    #[arg(
        long,
        env = "GATEWAY_TOKEN",
        hide_env_values = true,
        conflicts_with = "token_file"
    )]
    pub token: Option<String>,

    /// File holding the gateway bearer credential.
    #[arg(long, env = "GATEWAY_TOKEN_FILE")]
    pub token_file: Option<PathBuf>,

    /// The control plane's Ed25519 ticket-signing public key (32 raw bytes,
    /// base64 or base64url).
    #[arg(long, env = "GATEWAY_TICKET_PUBLIC_KEY")]
    pub ticket_public_key: String,

    /// Exact browser origins allowed to open sessions (comma-separated).
    #[arg(
        long,
        env = "GATEWAY_ALLOWED_ORIGINS",
        value_delimiter = ',',
        required = true
    )]
    pub allowed_origins: Vec<String>,

    /// Private CIDRs SSH targets may resolve to (comma-separated). Public
    /// addresses are always allowed; loopback, link-local, and NAT64 never.
    #[arg(long, env = "GATEWAY_ALLOW_TARGET_CIDRS", value_delimiter = ',')]
    pub allow_target_cidrs: Vec<String>,

    /// Agent credential files that must not be readable by the gateway user.
    #[arg(
        long,
        env = "GATEWAY_AGENT_CREDENTIAL_FILES",
        value_delimiter = ',',
        default_values = DEFAULT_AGENT_CREDENTIAL_FILES
    )]
    pub agent_credential_files: Vec<PathBuf>,

    /// Maximum concurrent browser sessions.
    #[arg(
        long,
        env = "GATEWAY_MAX_SESSIONS",
        default_value_t = 32,
        value_parser = clap::value_parser!(u16).range(1..=1024)
    )]
    pub max_sessions: u16,

    /// Log level: trace, debug, info, warn, or error.
    #[arg(long, env = "GATEWAY_LOG_LEVEL", default_value = "info")]
    pub log_level: String,
}

/// A bearer credential that never prints.
pub(crate) struct GatewayToken(Zeroizing<String>);

impl GatewayToken {
    #[must_use]
    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for GatewayToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("GatewayToken(<redacted>)")
    }
}

/// TLS material for serving `wss://` directly.
#[derive(Debug, Clone)]
pub(crate) struct TlsFiles {
    pub cert: PathBuf,
    pub key: PathBuf,
}

/// Validated gateway configuration.
#[derive(Debug)]
pub(crate) struct GatewayConfig {
    pub listen: SocketAddr,
    pub tls: Option<TlsFiles>,
    pub gateway_id: String,
    pub control_plane_url: Url,
    pub token: GatewayToken,
    pub ticket_public_key: [u8; 32],
    pub origins: OriginAllowlist,
    pub target_policy: TargetPolicy,
    pub max_sessions: usize,
}

/// Why the gateway refused to start.
#[derive(Debug, thiserror::Error)]
pub(crate) enum ConfigError {
    #[error(
        "environment variable {0} belongs to another server-agent mode; the gateway reads only GATEWAY_*"
    )]
    ForeignEnvironment(String),
    #[error(
        "agent credential file {0} is readable by the gateway user; run the gateway as a separate system user"
    )]
    AgentCredentialsReadable(PathBuf),
    #[error(
        "a plaintext listener must bind a loopback address; configure --tls-cert and --tls-key"
    )]
    PlaintextOffHost,
    #[error("--gateway-id must be 1-128 characters")]
    InvalidGatewayId,
    #[error("--control-plane-url must be an https URL (http only for loopback)")]
    InvalidControlPlaneUrl,
    #[error("exactly one of --token or --token-file is required")]
    MissingToken,
    #[error("failed to read --token-file: {0}")]
    TokenFile(std::io::Error),
    #[error("--ticket-public-key must be a 32-byte Ed25519 key in base64 or base64url")]
    InvalidTicketKey,
    #[error(transparent)]
    Origin(#[from] OriginError),
    #[error(transparent)]
    Cidr(#[from] CidrError),
}

impl GatewayConfig {
    /// Validates `args` against the variable names of the process
    /// environment.
    pub(crate) fn from_args<I>(args: GatewayArgs, environment: I) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = String>,
    {
        reject_foreign_environment(environment)?;
        reject_readable_credentials(&args.agent_credential_files)?;
        let tls = match (args.tls_cert, args.tls_key) {
            (Some(cert), Some(key)) => Some(TlsFiles { cert, key }),
            _ => None,
        };
        if tls.is_none() && !args.listen.ip().is_loopback() {
            return Err(ConfigError::PlaintextOffHost);
        }
        let gateway_id = args.gateway_id.trim().to_string();
        if gateway_id.is_empty() || gateway_id.len() > 128 {
            return Err(ConfigError::InvalidGatewayId);
        }
        let token = match (args.token, args.token_file) {
            (Some(token), None) => token,
            (None, Some(path)) => std::fs::read_to_string(path).map_err(ConfigError::TokenFile)?,
            _ => return Err(ConfigError::MissingToken),
        };
        let token = Zeroizing::new(token.trim().to_string());
        if token.is_empty() {
            return Err(ConfigError::MissingToken);
        }
        let target_policy = TargetPolicy::new(
            args.allow_target_cidrs
                .iter()
                .map(|cidr| cidr.trim())
                .filter(|cidr| !cidr.is_empty())
                .map(str::parse::<Cidr>)
                .collect::<Result<_, _>>()?,
        );
        Ok(Self {
            listen: args.listen,
            tls,
            gateway_id,
            control_plane_url: parse_control_plane_url(&args.control_plane_url)?,
            token: GatewayToken(token),
            ticket_public_key: parse_ed25519_key(&args.ticket_public_key)
                .ok_or(ConfigError::InvalidTicketKey)?,
            origins: OriginAllowlist::new(args.allowed_origins)?,
            target_policy,
            max_sessions: usize::from(args.max_sessions),
        })
    }
}

fn reject_foreign_environment<I>(environment: I) -> Result<(), ConfigError>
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
    Ok(())
}

fn reject_readable_credentials(paths: &[PathBuf]) -> Result<(), ConfigError> {
    match paths.iter().find(|path| is_readable(path)) {
        Some(path) => Err(ConfigError::AgentCredentialsReadable(path.clone())),
        None => Ok(()),
    }
}

/// Opening for read is the real permission check (mode bits, ACLs, MAC);
/// any failure, including absence, means the gateway cannot read it.
fn is_readable(path: &Path) -> bool {
    File::open(path).is_ok()
}

fn parse_control_plane_url(value: &str) -> Result<Url, ConfigError> {
    let mut url = Url::parse(value.trim()).map_err(|_| ConfigError::InvalidControlPlaneUrl)?;
    let loopback = match url.host_str() {
        Some("localhost") => true,
        Some(host) => host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback()),
        None => false,
    };
    let secure = url.scheme() == "https" || (url.scheme() == "http" && loopback);
    if !secure || url.username() != "" || url.password().is_some() || url.query().is_some() {
        return Err(ConfigError::InvalidControlPlaneUrl);
    }
    // Endpoint paths are joined relative to the base, so it must end in `/`.
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    Ok(url)
}

/// Decodes a raw 32-byte Ed25519 public key from base64url or base64.
#[must_use]
pub(crate) fn parse_ed25519_key(value: &str) -> Option<[u8; 32]> {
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
        args: GatewayArgs,
    }

    const KEY: &str = "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg";

    /// Parses the baseline flags, letting `overrides` replace any of them.
    fn args(overrides: &[&str]) -> GatewayArgs {
        let baseline = [
            ("--gateway-id", "gw_test"),
            ("--control-plane-url", "https://blossom.example.com/api"),
            ("--token", "gwt_secret"),
            ("--ticket-public-key", KEY),
            ("--allowed-origins", "https://blossom.example.com"),
            (
                "--agent-credential-files",
                "/nonexistent/blossom/credentials.json",
            ),
        ];
        let mut argv = vec!["gateway"];
        for (flag, value) in baseline {
            if !overrides.contains(&flag) {
                argv.extend([flag, value]);
            }
        }
        argv.extend_from_slice(overrides);
        Harness::try_parse_from(argv).expect("arguments parse").args
    }

    fn env(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn a_minimal_loopback_configuration_validates() {
        let config = GatewayConfig::from_args(args(&[]), env(&["PATH", "GATEWAY_ID"]))
            .expect("valid configuration");
        assert_eq!(config.gateway_id, "gw_test");
        assert_eq!(
            config.control_plane_url.as_str(),
            "https://blossom.example.com/api/"
        );
        assert_eq!(config.token.expose(), "gwt_secret");
        assert!(!format!("{config:?}").contains("gwt_secret"));
    }

    #[test]
    fn foreign_mode_environment_fails_closed() {
        for name in ["AGENT_TOKEN", "AGENT_URL", "LOCAL_BRIDGE_LISTEN"] {
            assert!(
                matches!(
                    GatewayConfig::from_args(args(&[]), env(&["PATH", name])),
                    Err(ConfigError::ForeignEnvironment(found)) if found == name
                ),
                "{name}"
            );
        }
    }

    #[test]
    fn a_readable_agent_credential_file_fails_closed() {
        let path = std::env::temp_dir().join(format!(
            "blossom-gateway-test-credentials-{}.json",
            std::process::id()
        ));
        std::fs::write(&path, "{}").unwrap();
        let path_text = path.to_str().unwrap().to_string();
        let result =
            GatewayConfig::from_args(args(&["--agent-credential-files", &path_text]), env(&[]));
        std::fs::remove_file(&path).unwrap();
        assert!(matches!(
            result,
            Err(ConfigError::AgentCredentialsReadable(found)) if found == path
        ));
    }

    #[test]
    fn plaintext_listeners_must_stay_on_loopback() {
        assert!(matches!(
            GatewayConfig::from_args(args(&["--listen", "0.0.0.0:8022"]), env(&[])),
            Err(ConfigError::PlaintextOffHost)
        ));
        assert!(GatewayConfig::from_args(args(&["--listen", "[::1]:8022"]), env(&[])).is_ok());
    }

    #[test]
    fn control_plane_url_and_ticket_key_are_validated() {
        assert!(matches!(
            GatewayConfig::from_args(
                args(&["--control-plane-url", "http://blossom.example.com/api"]),
                env(&[])
            ),
            Err(ConfigError::InvalidControlPlaneUrl)
        ));
        assert!(
            GatewayConfig::from_args(
                args(&["--control-plane-url", "http://127.0.0.1:3000/api"]),
                env(&[])
            )
            .is_ok()
        );
        assert!(matches!(
            GatewayConfig::from_args(args(&["--ticket-public-key", "c2hvcnQ"]), env(&[])),
            Err(ConfigError::InvalidTicketKey)
        ));
        assert!(matches!(
            GatewayConfig::from_args(args(&["--allow-target-cidrs", "10.0.0.1/8"]), env(&[])),
            Err(ConfigError::Cidr(_))
        ));
    }
}
