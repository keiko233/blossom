//! Anti-SSRF target resolution and dialing for `jump_agent` tunnel targets.
//!
//! This mirrors `blossom-ssh-gateway`'s guard so both outbound SSH paths
//! enforce one policy, but is kept as a private copy: the tunnel crate must not
//! link the gateway (and its SSH stack) into the proxy agent.
//!
//! A target name is resolved exactly once, every returned address is checked
//! against the block list and the private-range allowlist, and only verified IP
//! literals are dialed, so a second DNS answer can never redirect the
//! connection (DNS rebinding). The first bytes from the target must be an
//! `SSH-2.0-` identification line. Errors are normalized to stable codes and
//! never echo remote banners.

use std::fmt;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;
use std::time::Duration;

use async_trait::async_trait;
use tokio::net::TcpStream;
use tokio::time;

/// The identification prefix every SSH 2.0 server sends first.
pub(crate) const SSH_BANNER_PREFIX: &[u8] = b"SSH-2.0-";

const RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const BANNER_TIMEOUT: Duration = Duration::from_secs(10);
/// Delay between banner peeks while only part of the prefix has arrived.
const BANNER_POLL: Duration = Duration::from_millis(10);

/// Why an address may not be dialed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BlockReason {
    Unspecified,
    Loopback,
    LinkLocal,
    Multicast,
    Reserved,
    Nat64,
    TunnelEmbedded,
    PrivateNotAllowlisted,
}

impl fmt::Display for BlockReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match self {
            Self::Unspecified => "unspecified address",
            Self::Loopback => "loopback address",
            Self::LinkLocal => "link-local or metadata address",
            Self::Multicast => "multicast address",
            Self::Reserved => "reserved address",
            Self::Nat64 => "NAT64 address",
            Self::TunnelEmbedded => "tunnel-embedded IPv4 address",
            Self::PrivateNotAllowlisted => "private address outside the CIDR allowlist",
        };
        f.write_str(text)
    }
}

/// A normalized dial failure, reported as a [`crate::wire::TunnelErrorCode`].
#[derive(Debug, thiserror::Error)]
pub(crate) enum DialError {
    #[error("target host is not a valid hostname or IP literal")]
    InvalidHost,
    #[error("target host uses an obfuscated numeric address form")]
    ObfuscatedAddress,
    #[error("target port is invalid")]
    InvalidPort,
    #[error("target port is not in the jump allowlist")]
    PortNotAllowed,
    #[error("target address is blocked: {0}")]
    Blocked(BlockReason),
    #[error("target name did not resolve")]
    ResolveFailed,
    #[error("connection to the target timed out")]
    ConnectTimeout,
    #[error("connection to the target failed")]
    ConnectFailed,
    #[error("target did not present an SSH-2.0 identification")]
    BannerMismatch,
    #[error("target identification timed out")]
    BannerTimeout,
}

/// An IPv4 or IPv6 network in CIDR notation, with no host bits set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Cidr {
    network: IpAddr,
    prefix: u8,
}

/// A malformed `AGENT_SSH_JUMP_ALLOW_CIDRS` entry.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("invalid CIDR `{0}`: expected a network such as 10.0.0.0/8 with no host bits set")]
pub(crate) struct CidrError(String);

impl Cidr {
    /// Whether `ip` (already canonicalized) falls inside this network.
    #[must_use]
    pub(crate) fn contains(&self, ip: IpAddr) -> bool {
        match (self.network, ip) {
            (IpAddr::V4(network), IpAddr::V4(ip)) => v4_in(ip, network, self.prefix),
            (IpAddr::V6(network), IpAddr::V6(ip)) => v6_in(ip, network, self.prefix),
            _ => false,
        }
    }
}

impl FromStr for Cidr {
    type Err = CidrError;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let error = || CidrError(text.to_string());
        let (address, prefix) = text.trim().split_once('/').ok_or_else(error)?;
        let network: IpAddr = address.parse().map_err(|_| error())?;
        let prefix: u8 = prefix.parse().map_err(|_| error())?;
        let canonical = match network {
            IpAddr::V4(v4) if prefix <= 32 => v4 == mask_v4(v4, prefix),
            // An IPv4-mapped network must be written in IPv4 notation so it
            // matches the canonicalized addresses it is compared against.
            IpAddr::V6(v6) if prefix <= 128 && v6.to_ipv4_mapped().is_none() => {
                v6 == mask_v6(v6, prefix)
            }
            _ => false,
        };
        if !canonical {
            return Err(error());
        }
        Ok(Self { network, prefix })
    }
}

fn mask_v4(ip: Ipv4Addr, prefix: u8) -> Ipv4Addr {
    let mask = u32::MAX.checked_shl(32 - u32::from(prefix)).unwrap_or(0);
    Ipv4Addr::from(u32::from(ip) & mask)
}

fn mask_v6(ip: Ipv6Addr, prefix: u8) -> Ipv6Addr {
    let mask = u128::MAX.checked_shl(128 - u32::from(prefix)).unwrap_or(0);
    Ipv6Addr::from(u128::from(ip) & mask)
}

fn v4_in(ip: Ipv4Addr, network: Ipv4Addr, prefix: u8) -> bool {
    mask_v4(ip, prefix) == mask_v4(network, prefix)
}

fn v6_in(ip: Ipv6Addr, network: Ipv6Addr, prefix: u8) -> bool {
    mask_v6(ip, prefix) == mask_v6(network, prefix)
}

/// Maps an IPv4-mapped IPv6 address to IPv4 so it is classified and dialed as
/// the IPv4 address it reaches.
#[must_use]
pub(crate) fn canonicalize(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        IpAddr::V4(_) => ip,
    }
}

fn hard_block(ip: IpAddr) -> Option<BlockReason> {
    match ip {
        IpAddr::V4(v4) => {
            let in_net = |a, b, c, d, prefix| v4_in(v4, Ipv4Addr::new(a, b, c, d), prefix);
            if in_net(0, 0, 0, 0, 8) {
                Some(BlockReason::Unspecified)
            } else if in_net(127, 0, 0, 0, 8) {
                Some(BlockReason::Loopback)
            } else if in_net(169, 254, 0, 0, 16) {
                Some(BlockReason::LinkLocal)
            } else if in_net(224, 0, 0, 0, 4) {
                Some(BlockReason::Multicast)
            } else if in_net(240, 0, 0, 0, 4) {
                Some(BlockReason::Reserved)
            } else {
                None
            }
        }
        IpAddr::V6(v6) => {
            let in_net = |network: Ipv6Addr, prefix| v6_in(v6, network, prefix);
            if v6.is_unspecified() {
                Some(BlockReason::Unspecified)
            } else if v6.is_loopback() {
                Some(BlockReason::Loopback)
            } else if in_net(Ipv6Addr::new(0, 0, 0, 0, 0, 0, 0, 0), 96) {
                // Deprecated IPv4-compatible addresses (`::a.b.c.d`).
                Some(BlockReason::TunnelEmbedded)
            } else if in_net(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 0), 10) {
                Some(BlockReason::LinkLocal)
            } else if in_net(Ipv6Addr::new(0xff00, 0, 0, 0, 0, 0, 0, 0), 8) {
                Some(BlockReason::Multicast)
            } else if in_net(Ipv6Addr::new(0x64, 0xff9b, 0, 0, 0, 0, 0, 0), 96)
                || in_net(Ipv6Addr::new(0x64, 0xff9b, 1, 0, 0, 0, 0, 0), 48)
            {
                Some(BlockReason::Nat64)
            } else if in_net(Ipv6Addr::new(0x2002, 0, 0, 0, 0, 0, 0, 0), 16)
                || in_net(Ipv6Addr::new(0x2001, 0, 0, 0, 0, 0, 0, 0), 32)
            {
                // 6to4 and Teredo embed an arbitrary IPv4 address.
                Some(BlockReason::TunnelEmbedded)
            } else {
                None
            }
        }
    }
}

fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let in_net = |a, b, c, d, prefix| v4_in(v4, Ipv4Addr::new(a, b, c, d), prefix);
            in_net(10, 0, 0, 0, 8)
                || in_net(172, 16, 0, 0, 12)
                || in_net(192, 168, 0, 0, 16)
                || in_net(100, 64, 0, 0, 10)
                || in_net(192, 0, 0, 0, 24)
                || in_net(198, 18, 0, 0, 15)
        }
        IpAddr::V6(v6) => {
            v6_in(v6, Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 0), 7)
                || v6_in(v6, Ipv6Addr::new(0xfec0, 0, 0, 0, 0, 0, 0, 0), 10)
        }
    }
}

/// Which addresses outbound SSH may reach.
///
/// Loopback, unspecified, link-local/metadata, multicast, reserved, NAT64, and
/// tunnel-embedded addresses are always refused. Private ranges (RFC 1918,
/// CGNAT/Tailscale `100.64.0.0/10`, ULA `fc00::/7`) are refused unless an
/// explicit CIDR allowlist entry covers them. The allowlist never overrides a
/// hard block.
#[derive(Debug, Clone, Default)]
pub(crate) struct TargetPolicy {
    allow: Vec<Cidr>,
    /// Lets in-process tests reach a mock SSH server on loopback. Never
    /// compiled into a release build.
    #[cfg(test)]
    allow_loopback: bool,
}

impl TargetPolicy {
    #[must_use]
    pub(crate) fn new(allow: Vec<Cidr>) -> Self {
        Self {
            allow,
            #[cfg(test)]
            allow_loopback: false,
        }
    }

    #[cfg(test)]
    #[must_use]
    pub(crate) fn loopback_for_tests() -> Self {
        Self {
            allow: Vec::new(),
            allow_loopback: true,
        }
    }

    /// Returns the canonical address to dial, or why it is blocked.
    pub(crate) fn check(&self, ip: IpAddr) -> Result<IpAddr, BlockReason> {
        let ip = canonicalize(ip);
        if let Some(reason) = hard_block(ip) {
            #[cfg(test)]
            if self.allow_loopback && reason == BlockReason::Loopback {
                return Ok(ip);
            }
            return Err(reason);
        }
        if is_private(ip) && !self.allow.iter().any(|cidr| cidr.contains(ip)) {
            return Err(BlockReason::PrivateNotAllowlisted);
        }
        Ok(ip)
    }
}

/// A syntactically valid target host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TargetHost {
    Ip(IpAddr),
    Name(String),
}

/// Parses an IP literal (IPv6 optionally in brackets) or a DNS hostname,
/// rejecting numeric forms that `getaddrinfo` would reinterpret as an address
/// (`2130706433`, `0177.0.0.1`, `127.1`, `0x7f000001`).
pub(crate) fn parse_host(host: &str) -> Result<TargetHost, DialError> {
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        return Ok(TargetHost::Ip(ip));
    }
    if host.is_empty() || host.len() > 253 {
        return Err(DialError::InvalidHost);
    }
    let labels: Vec<&str> = host.split('.').collect();
    for label in &labels {
        let valid = !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-');
        if !valid {
            return Err(DialError::InvalidHost);
        }
    }
    let last = labels.last().copied().unwrap_or_default();
    let numeric_tld = last.bytes().all(|b| b.is_ascii_digit());
    let hex_single_label = labels.len() == 1
        && (last.starts_with("0x") || last.starts_with("0X"))
        && last[2..].bytes().all(|b| b.is_ascii_hexdigit());
    if numeric_tld || hex_single_label {
        return Err(DialError::ObfuscatedAddress);
    }
    Ok(TargetHost::Name(host.to_ascii_lowercase()))
}

/// The single DNS lookup boundary, faked in tests.
#[async_trait]
pub(crate) trait Resolver: Send + Sync {
    async fn resolve(&self, host: &str) -> io::Result<Vec<IpAddr>>;
}

/// The operating system resolver.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct SystemResolver;

#[async_trait]
impl Resolver for SystemResolver {
    async fn resolve(&self, host: &str) -> io::Result<Vec<IpAddr>> {
        let addresses = tokio::net::lookup_host((host, 0)).await?;
        Ok(addresses.map(|address| address.ip()).collect())
    }
}

/// Resolves `host` once and returns the verified socket addresses to dial.
/// Any blocked address in the answer rejects the whole target.
pub(crate) async fn resolve_target(
    host: &str,
    port: u16,
    policy: &TargetPolicy,
    resolver: &dyn Resolver,
) -> Result<Vec<SocketAddr>, DialError> {
    if port == 0 {
        return Err(DialError::InvalidPort);
    }
    let candidates = match parse_host(host)? {
        TargetHost::Ip(ip) => vec![ip],
        TargetHost::Name(name) => time::timeout(RESOLVE_TIMEOUT, resolver.resolve(&name))
            .await
            .map_err(|_| DialError::ResolveFailed)?
            .map_err(|_| DialError::ResolveFailed)?,
    };
    if candidates.is_empty() {
        return Err(DialError::ResolveFailed);
    }
    let mut verified: Vec<SocketAddr> = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let ip = policy.check(candidate).map_err(DialError::Blocked)?;
        let address = SocketAddr::new(ip, port);
        if !verified.contains(&address) {
            verified.push(address);
        }
    }
    Ok(verified)
}

/// The result of inspecting the first bytes a target sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BannerStatus {
    Incomplete,
    Valid,
    Invalid,
}

/// Classifies a received prefix against [`SSH_BANNER_PREFIX`].
#[must_use]
pub(crate) fn banner_status(received: &[u8]) -> BannerStatus {
    let compared = received.len().min(SSH_BANNER_PREFIX.len());
    if received[..compared] != SSH_BANNER_PREFIX[..compared] {
        BannerStatus::Invalid
    } else if compared < SSH_BANNER_PREFIX.len() {
        BannerStatus::Incomplete
    } else {
        BannerStatus::Valid
    }
}

/// Dials verified IP literals in order and returns the first stream whose
/// target presents an `SSH-2.0-` identification. The banner is only peeked,
/// so the SSH client still reads it.
pub(crate) async fn dial(addresses: &[SocketAddr]) -> Result<TcpStream, DialError> {
    let mut last_error = DialError::ConnectFailed;
    for address in addresses {
        match time::timeout(CONNECT_TIMEOUT, TcpStream::connect(address)).await {
            Ok(Ok(stream)) => {
                let _ = stream.set_nodelay(true);
                verify_banner(&stream).await?;
                return Ok(stream);
            }
            Ok(Err(_)) => last_error = DialError::ConnectFailed,
            Err(_) => last_error = DialError::ConnectTimeout,
        }
    }
    Err(last_error)
}

async fn verify_banner(stream: &TcpStream) -> Result<(), DialError> {
    let check = async {
        let mut buffer = [0u8; SSH_BANNER_PREFIX.len()];
        loop {
            let read = stream
                .peek(&mut buffer)
                .await
                .map_err(|_| DialError::ConnectFailed)?;
            if read == 0 {
                return Err(DialError::BannerMismatch);
            }
            match banner_status(&buffer[..read]) {
                BannerStatus::Valid => return Ok(()),
                BannerStatus::Invalid => return Err(DialError::BannerMismatch),
                // A peek returns the same partial bytes until more arrive.
                BannerStatus::Incomplete => time::sleep(BANNER_POLL).await,
            }
        }
    };
    time::timeout(BANNER_TIMEOUT, check)
        .await
        .map_err(|_| DialError::BannerTimeout)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt as _;
    use tokio::net::TcpListener;

    fn ip(text: &str) -> IpAddr {
        text.parse().expect("test address parses")
    }

    fn policy(allow: &[&str]) -> TargetPolicy {
        TargetPolicy::new(
            allow
                .iter()
                .map(|cidr| cidr.parse().expect("test cidr parses"))
                .collect(),
        )
    }

    struct FakeResolver(Vec<IpAddr>);

    #[async_trait]
    impl Resolver for FakeResolver {
        async fn resolve(&self, _host: &str) -> io::Result<Vec<IpAddr>> {
            Ok(self.0.clone())
        }
    }

    #[test]
    fn hard_blocked_ranges_are_refused_even_when_allowlisted() {
        let everything = policy(&["0.0.0.0/0", "::/0"]);
        let cases = [
            ("0.0.0.0", BlockReason::Unspecified),
            ("0.1.2.3", BlockReason::Unspecified),
            ("::", BlockReason::Unspecified),
            ("127.0.0.1", BlockReason::Loopback),
            ("127.255.0.9", BlockReason::Loopback),
            ("::1", BlockReason::Loopback),
            ("169.254.169.254", BlockReason::LinkLocal),
            ("fe80::1", BlockReason::LinkLocal),
            ("224.0.0.1", BlockReason::Multicast),
            ("ff02::1", BlockReason::Multicast),
            ("255.255.255.255", BlockReason::Reserved),
            ("64:ff9b::7f00:1", BlockReason::Nat64),
            ("64:ff9b::808:808", BlockReason::Nat64),
            ("64:ff9b:1::1", BlockReason::Nat64),
            ("2002:7f00:1::", BlockReason::TunnelEmbedded),
            ("2001:0:4136:e378::1", BlockReason::TunnelEmbedded),
            ("::7f00:1", BlockReason::TunnelEmbedded),
        ];
        for (address, reason) in cases {
            assert_eq!(everything.check(ip(address)), Err(reason), "{address}");
        }
    }

    #[test]
    fn ipv4_mapped_addresses_are_classified_as_ipv4() {
        let none = policy(&[]);
        assert_eq!(
            none.check(ip("::ffff:127.0.0.1")),
            Err(BlockReason::Loopback)
        );
        assert_eq!(
            none.check(ip("::ffff:169.254.169.254")),
            Err(BlockReason::LinkLocal)
        );
        assert_eq!(
            none.check(ip("::ffff:10.0.0.1")),
            Err(BlockReason::PrivateNotAllowlisted)
        );
        assert_eq!(none.check(ip("::ffff:8.8.8.8")), Ok(ip("8.8.8.8")));
    }

    #[test]
    fn private_ranges_require_an_explicit_cidr() {
        let none = policy(&[]);
        for address in [
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "100.100.1.1",
            "fd00::1",
        ] {
            assert_eq!(
                none.check(ip(address)),
                Err(BlockReason::PrivateNotAllowlisted),
                "{address}"
            );
        }
        let tailscale = policy(&["100.64.0.0/10", "fd00::/8"]);
        assert_eq!(tailscale.check(ip("100.100.1.1")), Ok(ip("100.100.1.1")));
        assert_eq!(tailscale.check(ip("fd00::1")), Ok(ip("fd00::1")));
        assert_eq!(
            tailscale.check(ip("10.1.2.3")),
            Err(BlockReason::PrivateNotAllowlisted)
        );
        assert_eq!(none.check(ip("203.0.113.7")), Ok(ip("203.0.113.7")));
        assert_eq!(none.check(ip("2606:4700::1111")), Ok(ip("2606:4700::1111")));
    }

    #[test]
    fn cidr_parsing_rejects_host_bits_and_mapped_networks() {
        assert!("10.0.0.0/8".parse::<Cidr>().is_ok());
        assert!("0.0.0.0/0".parse::<Cidr>().is_ok());
        assert!("fd00::/8".parse::<Cidr>().is_ok());
        for bad in [
            "10.0.0.1/8",
            "10.0.0.0/33",
            "10.0.0.0",
            "fd00::1/8",
            "::ffff:10.0.0.0/104",
            "example.com/8",
        ] {
            assert!(bad.parse::<Cidr>().is_err(), "{bad}");
        }
    }

    #[test]
    fn obfuscated_numeric_hosts_are_rejected() {
        for host in [
            "2130706433",
            "0177.0.0.1",
            "127.1",
            "0x7f000001",
            "0x7f.0.0.1",
        ] {
            assert!(
                matches!(parse_host(host), Err(DialError::ObfuscatedAddress)),
                "{host}"
            );
        }
        for host in ["bad host", "-bad.example", "a..b", ""] {
            assert!(
                matches!(parse_host(host), Err(DialError::InvalidHost)),
                "{host}"
            );
        }
        assert_eq!(
            parse_host("Ssh.Example.COM").expect("valid name"),
            TargetHost::Name("ssh.example.com".to_string())
        );
        assert_eq!(
            parse_host("[2001:db8::1]").expect("bracketed literal"),
            TargetHost::Ip(ip("2001:db8::1"))
        );
    }

    #[tokio::test]
    async fn a_single_blocked_answer_rejects_the_whole_name() {
        let resolver = FakeResolver(vec![ip("203.0.113.7"), ip("127.0.0.1")]);
        let result = resolve_target("rebind.example.com", 22, &policy(&[]), &resolver).await;
        assert!(matches!(
            result,
            Err(DialError::Blocked(BlockReason::Loopback))
        ));

        let resolver = FakeResolver(vec![ip("::ffff:203.0.113.7"), ip("203.0.113.7")]);
        let verified = resolve_target("ok.example.com", 22, &policy(&[]), &resolver)
            .await
            .expect("public answers resolve");
        assert_eq!(verified, vec!["203.0.113.7:22".parse().unwrap()]);

        let empty = FakeResolver(Vec::new());
        assert!(matches!(
            resolve_target("none.example.com", 22, &policy(&[]), &empty).await,
            Err(DialError::ResolveFailed)
        ));
        assert!(matches!(
            resolve_target("203.0.113.7", 0, &policy(&[]), &empty).await,
            Err(DialError::InvalidPort)
        ));
    }

    #[test]
    fn banner_prefix_is_classified_incrementally() {
        assert_eq!(banner_status(b""), BannerStatus::Incomplete);
        assert_eq!(banner_status(b"SSH-2"), BannerStatus::Incomplete);
        assert_eq!(banner_status(b"SSH-2.0-OpenSSH_9.6"), BannerStatus::Valid);
        assert_eq!(banner_status(b"SSH-1.99-old"), BannerStatus::Invalid);
        assert_eq!(banner_status(b"HTTP/1.1 400"), BannerStatus::Invalid);
    }

    async fn serve_once(payload: &'static [u8]) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.write_all(payload).await.unwrap();
            // Keep the socket open long enough for the peek.
            time::sleep(Duration::from_millis(200)).await;
        });
        address
    }

    #[tokio::test]
    async fn dial_requires_an_ssh_banner_and_does_not_consume_it() {
        use tokio::io::AsyncReadExt as _;

        let address = serve_once(b"SSH-2.0-Test\r\n").await;
        let mut stream = dial(&[address]).await.expect("ssh banner accepted");
        let mut received = [0u8; 14];
        stream.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"SSH-2.0-Test\r\n");

        let address = serve_once(b"HTTP/1.1 200 OK\r\n").await;
        assert!(matches!(
            dial(&[address]).await,
            Err(DialError::BannerMismatch)
        ));
    }
}
