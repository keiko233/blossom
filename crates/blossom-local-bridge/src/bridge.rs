//! Loopback WebSocket-to-TCP bridge for `browser_direct` SSH.
//!
//! The upgrade must target [`BRIDGE_PATH`] with no query, a `Host` of
//! `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding defense), and the
//! exact configured `Origin`. The first frame must be
//! `{"type":"connect","secret":"...","ticket":"..."}` carrying the launch
//! secret and a control-plane-signed target ticket. Only then is the ticket's
//! IP literal dialed, and only when its port is allowlisted and the target's
//! first bytes are an `SSH-2.0-` identification. After a `ready` frame,
//! binary frames carry raw TCP bytes in both directions; the SSH protocol
//! itself runs end to end in the browser.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Context as _;
use futures_util::{Sink, SinkExt as _, Stream, StreamExt as _};
use http::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::time;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tracing::{debug, info, warn};

use crate::config::{LaunchSecret, LocalBridgeArgs, LocalBridgeConfig};
use crate::ticket::{TicketError, TicketVerifier};

/// The only WebSocket path the bridge serves.
pub const BRIDGE_PATH: &str = "/bridge/v1";
/// The identification prefix every SSH 2.0 server sends first.
pub(crate) const SSH_BANNER_PREFIX: &[u8] = b"SSH-2.0-";

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const BANNER_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MESSAGE_BYTES: usize = 256 * 1024;
const READ_CHUNK_BYTES: usize = 32 * 1024;

#[derive(Debug, thiserror::Error)]
enum BridgeError {
    #[error("no connect frame arrived in time")]
    AuthTimeout,
    #[error("the client violated the bridge protocol")]
    Protocol,
    #[error("the launch secret is wrong")]
    BadSecret,
    #[error(transparent)]
    Ticket(#[from] TicketError),
    #[error("the target port is not allowlisted")]
    PortNotAllowed,
    #[error("the target address is not dialable")]
    TargetBlocked,
    #[error("connection to the target timed out")]
    ConnectTimeout,
    #[error("connection to the target failed")]
    ConnectFailed,
    #[error("the target did not present an SSH-2.0 identification")]
    BannerMismatch,
    #[error("the target identification timed out")]
    BannerTimeout,
    #[error("websocket failure: {0}")]
    WebSocket(#[from] WsError),
}

impl BridgeError {
    fn code(&self) -> &'static str {
        match self {
            Self::AuthTimeout => "auth_timeout",
            Self::Protocol => "protocol_violation",
            Self::BadSecret => "launch_secret_invalid",
            Self::Ticket(error) => error.code(),
            Self::PortNotAllowed => "port_not_allowed",
            Self::TargetBlocked => "target_blocked",
            Self::ConnectTimeout => "connect_timeout",
            Self::ConnectFailed => "connect_failed",
            Self::BannerMismatch => "banner_mismatch",
            Self::BannerTimeout => "banner_timeout",
            Self::WebSocket(_) => "websocket_error",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientFrame {
    Connect { secret: String, ticket: String },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerFrame {
    Ready,
    Error { code: &'static str },
}

/// The result of inspecting the first bytes a target sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BannerStatus {
    Incomplete,
    Valid,
    Invalid,
}

fn banner_status(received: &[u8]) -> BannerStatus {
    let compared = received.len().min(SSH_BANNER_PREFIX.len());
    if received[..compared] != SSH_BANNER_PREFIX[..compared] {
        BannerStatus::Invalid
    } else if compared < SSH_BANNER_PREFIX.len() {
        BannerStatus::Incomplete
    } else {
        BannerStatus::Valid
    }
}

/// Shared state of a running bridge.
struct Bridge {
    allowed_hosts: Vec<String>,
    allowed_origin: String,
    secret: LaunchSecret,
    tickets: TicketVerifier,
    allowed_ports: Vec<u16>,
}

impl Bridge {
    fn new(config: LocalBridgeConfig) -> Self {
        let port = config.listen.port();
        let mut allowed_hosts = vec![format!("127.0.0.1:{port}"), format!("localhost:{port}")];
        if config.listen.is_ipv6() {
            allowed_hosts.push(format!("[::1]:{port}"));
        }
        Self {
            allowed_hosts,
            allowed_origin: config.allowed_origin,
            secret: config.launch_secret,
            tickets: TicketVerifier::new(config.control_plane_public_key),
            allowed_ports: config.allowed_ports,
        }
    }

    /// Accepts the upgrade only for the bridge path, with no query, a
    /// loopback `Host`, and the exact allowed `Origin`.
    fn check_upgrade(&self, request: &Request) -> Result<(), StatusCode> {
        if request.uri().path() != BRIDGE_PATH {
            return Err(StatusCode::NOT_FOUND);
        }
        if request.uri().query().is_some() {
            return Err(StatusCode::BAD_REQUEST);
        }
        let header = |name| {
            request
                .headers()
                .get(name)
                .and_then(|value: &http::HeaderValue| value.to_str().ok())
        };
        let host_allowed = header(http::header::HOST).is_some_and(|host| {
            self.allowed_hosts
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(host))
        });
        if !host_allowed {
            return Err(StatusCode::MISDIRECTED_REQUEST);
        }
        if header(http::header::ORIGIN) != Some(self.allowed_origin.as_str()) {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(())
    }

    /// Checks the launch secret, then the ticket, port allowlist, and target
    /// address, returning the address to dial. The secret is checked first so
    /// a caller without it cannot consume a ticket.
    fn authorize(&self, secret: &str, ticket: &str, now: u64) -> Result<SocketAddr, BridgeError> {
        if !self.secret.matches(secret) {
            return Err(BridgeError::BadSecret);
        }
        let ticket = self.tickets.verify(ticket, now)?;
        if !self.allowed_ports.contains(&ticket.target_port) {
            return Err(BridgeError::PortNotAllowed);
        }
        let ip = match ticket.target_ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ticket.target_ip, IpAddr::V4),
            IpAddr::V4(_) => ticket.target_ip,
        };
        let broadcast = matches!(ip, IpAddr::V4(v4) if v4.is_broadcast());
        if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() || broadcast {
            return Err(BridgeError::TargetBlocked);
        }
        Ok(SocketAddr::new(ip, ticket.target_port))
    }
}

/// Runs `server-agent local-bridge` until the process is stopped.
pub async fn run(args: LocalBridgeArgs) -> anyhow::Result<()> {
    let environment = std::env::vars_os().map(|(name, _)| name.to_string_lossy().into_owned());
    let config = LocalBridgeConfig::from_args(args, environment)?;
    let listener = TcpListener::bind(config.listen)
        .await
        .with_context(|| format!("failed to bind {}", config.listen))?;
    // The secret goes to the operator's terminal once, never to the log.
    println!(
        "Blossom local bridge listening on ws://{}{BRIDGE_PATH}",
        config.listen
    );
    println!(
        "Launch secret (paste into the Blossom SSH dialog): {}",
        config.launch_secret.expose()
    );
    info!(listen = %config.listen, "local bridge listening");
    let bridge = Arc::new(Bridge::new(config));
    loop {
        let stream = match listener.accept().await {
            Ok((stream, _)) => stream,
            Err(error) => {
                warn!(%error, "accept failed");
                time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let bridge = bridge.clone();
        tokio::spawn(async move { handle_connection(&bridge, stream).await });
    }
}

async fn handle_connection(bridge: &Bridge, stream: TcpStream) {
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    #[expect(
        clippy::result_large_err,
        reason = "tungstenite's handshake callback fixes the ErrorResponse type"
    )]
    let callback = |request: &Request, response: Response| match bridge.check_upgrade(request) {
        Ok(()) => Ok(response),
        Err(status) => {
            let mut rejection = ErrorResponse::new(None);
            *rejection.status_mut() = status;
            Err(rejection)
        }
    };
    let upgrade = tokio_tungstenite::accept_hdr_async_with_config(stream, callback, Some(config));
    let Ok(Ok(socket)) = time::timeout(HANDSHAKE_TIMEOUT, upgrade).await else {
        debug!("websocket upgrade refused or failed");
        return;
    };
    let (mut sink, mut source) = socket.split();
    let close = match run_bridge(bridge, &mut sink, &mut source).await {
        Ok(()) => CloseFrame {
            code: CloseCode::Normal,
            reason: "".into(),
        },
        Err(error) => {
            info!(code = error.code(), %error, "bridge session ended with an error");
            let _ = send(&mut sink, &ServerFrame::Error { code: error.code() }).await;
            CloseFrame {
                code: CloseCode::Policy,
                reason: error.code().into(),
            }
        }
    };
    let _ = sink.send(Message::Close(Some(close))).await;
}

async fn send<W>(sink: &mut W, frame: &ServerFrame) -> Result<(), BridgeError>
where
    W: Sink<Message, Error = WsError> + Unpin,
{
    let text = serde_json::to_string(frame).map_err(|_| BridgeError::Protocol)?;
    sink.send(Message::Text(text.into())).await?;
    Ok(())
}

async fn read_connect_frame<R>(source: &mut R) -> Result<(String, String), BridgeError>
where
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    while let Some(message) = source.next().await {
        match message? {
            Message::Text(text) => {
                let ClientFrame::Connect { secret, ticket } =
                    serde_json::from_str(text.as_str()).map_err(|_| BridgeError::Protocol)?;
                return Ok((secret, ticket));
            }
            Message::Ping(_) | Message::Pong(_) => {}
            _ => return Err(BridgeError::Protocol),
        }
    }
    Err(BridgeError::Protocol)
}

/// Dials `address` and reads until the `SSH-2.0-` prefix is confirmed,
/// returning the stream and the bytes already read.
async fn open_target(address: SocketAddr) -> Result<(TcpStream, Vec<u8>), BridgeError> {
    let mut stream = time::timeout(CONNECT_TIMEOUT, TcpStream::connect(address))
        .await
        .map_err(|_| BridgeError::ConnectTimeout)?
        .map_err(|_| BridgeError::ConnectFailed)?;
    let _ = stream.set_nodelay(true);
    let mut received = Vec::new();
    let read_banner = async {
        let mut chunk = [0u8; 256];
        loop {
            let read = stream
                .read(&mut chunk)
                .await
                .map_err(|_| BridgeError::ConnectFailed)?;
            if read == 0 {
                return Err(BridgeError::BannerMismatch);
            }
            received.extend_from_slice(&chunk[..read]);
            match banner_status(&received) {
                BannerStatus::Valid => return Ok(()),
                BannerStatus::Invalid => return Err(BridgeError::BannerMismatch),
                BannerStatus::Incomplete => {}
            }
        }
    };
    time::timeout(BANNER_TIMEOUT, read_banner)
        .await
        .map_err(|_| BridgeError::BannerTimeout)??;
    Ok((stream, received))
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

async fn run_bridge<W, R>(bridge: &Bridge, sink: &mut W, source: &mut R) -> Result<(), BridgeError>
where
    W: Sink<Message, Error = WsError> + Unpin,
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let (secret, ticket) = time::timeout(HANDSHAKE_TIMEOUT, read_connect_frame(source))
        .await
        .map_err(|_| BridgeError::AuthTimeout)??;
    let address = bridge.authorize(&secret, &ticket, unix_now())?;
    let (stream, banner) = open_target(address).await?;
    send(sink, &ServerFrame::Ready).await?;
    sink.send(Message::Binary(banner.into())).await?;
    relay(sink, source, stream).await
}

async fn relay<W, R>(sink: &mut W, source: &mut R, stream: TcpStream) -> Result<(), BridgeError>
where
    W: Sink<Message, Error = WsError> + Unpin,
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let (mut tcp_read, mut tcp_write) = stream.into_split();
    let mut buffer = vec![0u8; READ_CHUNK_BYTES];
    loop {
        tokio::select! {
            read = tcp_read.read(&mut buffer) => match read {
                Ok(0) | Err(_) => return Ok(()),
                Ok(read) => sink.send(Message::Binary(buffer[..read].to_vec().into())).await?,
            },
            frame = source.next() => match frame {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => {
                    let _ = tcp_write.shutdown().await;
                    return Ok(());
                }
                Some(Ok(Message::Binary(data))) => {
                    if let Err(error) = tcp_write.write_all(&data).await {
                        debug!(%error, "target write failed");
                        return Ok(());
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
                Some(Ok(Message::Text(_))) => return Err(BridgeError::Protocol),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ticket::tests::{claims, keypair, public_key, sign};
    use serde_json::json;

    fn bridge(ports: Vec<u16>) -> Bridge {
        Bridge {
            allowed_hosts: vec!["127.0.0.1:47022".to_string(), "localhost:47022".to_string()],
            allowed_origin: "https://blossom.example.com".to_string(),
            secret: LaunchSecret::generate().unwrap(),
            tickets: TicketVerifier::new(public_key(&keypair())),
            allowed_ports: ports,
        }
    }

    fn request(uri: &str, host: Option<&str>, origin: Option<&str>) -> Request {
        let mut builder = http::Request::builder().uri(uri);
        if let Some(host) = host {
            builder = builder.header(http::header::HOST, host);
        }
        if let Some(origin) = origin {
            builder = builder.header(http::header::ORIGIN, origin);
        }
        builder.body(()).unwrap()
    }

    const ORIGIN: Option<&str> = Some("https://blossom.example.com");

    #[test]
    fn dns_rebinding_hosts_are_rejected() {
        let bridge = bridge(vec![22]);
        for host in ["127.0.0.1:47022", "localhost:47022", "LOCALHOST:47022"] {
            assert_eq!(
                bridge.check_upgrade(&request(BRIDGE_PATH, Some(host), ORIGIN)),
                Ok(()),
                "{host}"
            );
        }
        for host in [
            Some("attacker.example:47022"),
            Some("127.0.0.1"),
            Some("127.0.0.1:1"),
            Some("[::1]:47022"),
            Some("localhost.attacker.example:47022"),
            None,
        ] {
            assert_eq!(
                bridge.check_upgrade(&request(BRIDGE_PATH, host, ORIGIN)),
                Err(StatusCode::MISDIRECTED_REQUEST),
                "{host:?}"
            );
        }
    }

    #[test]
    fn origin_path_and_query_are_enforced() {
        let bridge = bridge(vec![22]);
        let host = Some("127.0.0.1:47022");
        assert_eq!(
            bridge.check_upgrade(&request(
                BRIDGE_PATH,
                host,
                Some("https://evil.example.com")
            )),
            Err(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            bridge.check_upgrade(&request(BRIDGE_PATH, host, None)),
            Err(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            bridge.check_upgrade(&request("/bridge/v1?ticket=x", host, ORIGIN)),
            Err(StatusCode::BAD_REQUEST)
        );
        assert_eq!(
            bridge.check_upgrade(&request("/", host, ORIGIN)),
            Err(StatusCode::NOT_FOUND)
        );
    }

    #[test]
    fn authorization_requires_secret_ticket_and_allowlisted_port() {
        let bridge = bridge(vec![22]);
        let keypair = keypair();
        let now = 1_800_000_000;
        let secret = bridge.secret.expose().to_string();

        let token = sign(&keypair, &claims("jti_000010", now + 60));
        assert!(matches!(
            bridge.authorize("wrong", &token, now),
            Err(BridgeError::BadSecret)
        ));
        // A wrong secret must not have consumed the ticket.
        assert_eq!(
            bridge.authorize(&secret, &token, now).unwrap(),
            "192.168.1.20:22".parse().unwrap()
        );
        assert!(matches!(
            bridge.authorize(&secret, &token, now),
            Err(BridgeError::Ticket(TicketError::Replayed))
        ));

        let mut other_port = claims("jti_000011", now + 60);
        other_port["targetPort"] = json!(2222);
        let token = sign(&keypair, &other_port);
        assert!(matches!(
            bridge.authorize(&secret, &token, now),
            Err(BridgeError::PortNotAllowed)
        ));

        let token = sign(&keypair, &claims("jti_000012", now - 1));
        assert!(matches!(
            bridge.authorize(&secret, &token, now),
            Err(BridgeError::Ticket(TicketError::Expired))
        ));
    }

    #[test]
    fn loopback_and_broadcast_targets_are_refused_even_when_signed() {
        let bridge = bridge(vec![22]);
        let keypair = keypair();
        let now = 1_800_000_000;
        let secret = bridge.secret.expose().to_string();
        for (index, ip) in [
            "127.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "0.0.0.0",
            "255.255.255.255",
            "224.0.0.1",
        ]
        .into_iter()
        .enumerate()
        {
            let mut target = claims(&format!("jti_blocked{index}"), now + 60);
            target["targetIp"] = json!(ip);
            let token = sign(&keypair, &target);
            assert!(
                matches!(
                    bridge.authorize(&secret, &token, now),
                    Err(BridgeError::TargetBlocked)
                ),
                "{ip}"
            );
        }
    }

    #[test]
    fn banner_prefix_is_classified_incrementally() {
        assert_eq!(banner_status(b"SS"), BannerStatus::Incomplete);
        assert_eq!(banner_status(b"SSH-2.0-dropbear"), BannerStatus::Valid);
        assert_eq!(banner_status(b"SSH-1.5-old"), BannerStatus::Invalid);
        assert_eq!(banner_status(b"GET / HTTP/1.1"), BannerStatus::Invalid);
    }

    async fn serve_chunks(chunks: &'static [&'static [u8]]) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            for chunk in chunks {
                socket.write_all(chunk).await.unwrap();
                socket.flush().await.unwrap();
                time::sleep(Duration::from_millis(5)).await;
            }
            time::sleep(Duration::from_millis(100)).await;
        });
        address
    }

    #[tokio::test]
    async fn targets_must_send_an_ssh_banner_first() {
        let address = serve_chunks(&[b"SSH-", b"2.0-OpenSSH_9.6\r\n"]).await;
        let (_, received) = open_target(address).await.expect("split banner accepted");
        assert!(received.starts_with(b"SSH-2.0-"));

        let address = serve_chunks(&[b"220 smtp.example.com ESMTP\r\n"]).await;
        assert!(matches!(
            open_target(address).await,
            Err(BridgeError::BannerMismatch)
        ));
    }

    #[tokio::test]
    async fn the_first_frame_must_be_a_connect_frame() {
        let bridge = bridge(vec![22]);
        let mut source =
            futures_util::stream::iter(vec![Ok(Message::Binary(b"SSH-2.0-x".to_vec().into()))]);
        let mut sink = futures_util::sink::drain()
            .sink_map_err(|never: std::convert::Infallible| -> WsError { match never {} });
        assert!(matches!(
            run_bridge(&bridge, &mut sink, &mut source).await,
            Err(BridgeError::Protocol)
        ));
    }
}
