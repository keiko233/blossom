//! One tunnel: data-plane upgrade, guarded target dial, and the lossless
//! relay between them.

use std::fmt;
use std::time::Duration;

use futures_util::{Sink, SinkExt as _, Stream, StreamExt as _};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, DuplexStream};
use tokio::net::TcpStream;
use tokio::net::tcp::OwnedWriteHalf;
use tokio::sync::mpsc;
use tokio::time;
use tokio_tungstenite::tungstenite::Error as TungsteniteError;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

use blossom_ws_core::BearerSource;

use crate::config::TunnelConfig;
use crate::flow::{ReceiveWindow, SendCredit};
use crate::ssrf::{self, DialError, SystemResolver};
use crate::wire::{
    self, AgentFrame, CREDIT_GRANT_THRESHOLD, MAX_FRAME_BYTES, PeerFrame, TunnelErrorCode,
    WINDOW_BYTES,
};

/// How long buffered control-plane bytes may take to reach the target after
/// the control plane closes its side.
const FLUSH_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a closing handshake may take before the socket is dropped.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

/// A validated request to open one tunnel.
#[derive(Clone, PartialEq, Eq)]
pub struct TunnelRequest {
    pub tunnel_id: String,
    pub target_host: String,
    pub target_port: u16,
    /// Single-use data-plane credential; never logged.
    pub tunnel_token: String,
}

impl fmt::Debug for TunnelRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TunnelRequest")
            .field("tunnel_id", &self.tunnel_id)
            .field("target_host", &self.target_host)
            .field("target_port", &self.target_port)
            .field("tunnel_token", &"<redacted>")
            .finish()
    }
}

impl From<&DialError> for TunnelErrorCode {
    fn from(error: &DialError) -> Self {
        match error {
            DialError::InvalidHost => Self::InvalidHost,
            DialError::ObfuscatedAddress => Self::ObfuscatedAddress,
            DialError::InvalidPort => Self::InvalidPort,
            DialError::PortNotAllowed => Self::PortNotAllowed,
            DialError::Blocked(_) => Self::TargetBlocked,
            DialError::ResolveFailed => Self::ResolveFailed,
            DialError::ConnectTimeout => Self::ConnectTimeout,
            DialError::ConnectFailed => Self::ConnectFailed,
            DialError::BannerMismatch => Self::BannerMismatch,
            DialError::BannerTimeout => Self::BannerTimeout,
        }
    }
}

/// How a relay ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RelayEnd {
    /// The target closed its side.
    TargetClosed,
    /// The control plane closed the data plane.
    PeerClosed,
    /// The tunnel failed or was stopped.
    Failed(TunnelErrorCode),
}

/// Runs one tunnel to completion. Failures before the data plane exists
/// cannot be reported, so the control plane times the tunnel out.
pub(crate) async fn run(
    config: &TunnelConfig,
    auth: &dyn BearerSource,
    request: TunnelRequest,
    cancel: CancellationToken,
) {
    let mut socket = match connect(config, auth, &request, &cancel).await {
        Some(socket) => socket,
        None => return,
    };
    let target = tokio::select! {
        _ = cancel.cancelled() => Err(TunnelErrorCode::AgentShutdown),
        target = open_target(config, &request) => target.map_err(|error| {
            let code = TunnelErrorCode::from(&error);
            info!(tunnel_id = %request.tunnel_id, code = code.as_str(), "tunnel target refused: {error}");
            code
        }),
    };
    let target = match target {
        Ok(target) => target,
        Err(code) => {
            finish(&mut socket, &request.tunnel_id, RelayEnd::Failed(code)).await;
            return;
        }
    };
    let ready = AgentFrame::Ready {
        tunnel_id: &request.tunnel_id,
        window: WINDOW_BYTES,
        max_frame_bytes: MAX_FRAME_BYTES,
    };
    if socket
        .send(Message::Text(ready.encode().into()))
        .await
        .is_err()
    {
        debug!(tunnel_id = %request.tunnel_id, "data plane closed before the tunnel was ready");
        return;
    }
    info!(
        tunnel_id = %request.tunnel_id,
        target_port = request.target_port,
        "jump tunnel ready"
    );
    let limits = RelayLimits {
        idle: config.idle_timeout,
        lifetime: config.max_lifetime,
    };
    let end = relay(&mut socket, target, limits, &cancel).await;
    finish(&mut socket, &request.tunnel_id, end).await;
}

/// Opens the data plane only to report `code` (such as `capacity_exceeded`).
pub(crate) async fn reject(
    config: &TunnelConfig,
    auth: &dyn BearerSource,
    request: TunnelRequest,
    code: TunnelErrorCode,
    cancel: CancellationToken,
) {
    if let Some(mut socket) = connect(config, auth, &request, &cancel).await {
        finish(&mut socket, &request.tunnel_id, RelayEnd::Failed(code)).await;
    }
}

async fn connect(
    config: &TunnelConfig,
    auth: &dyn BearerSource,
    request: &TunnelRequest,
    cancel: &CancellationToken,
) -> Option<wire::DataPlane> {
    let connect = wire::connect(
        &config.url,
        auth,
        &request.tunnel_id,
        &request.tunnel_token,
        config.connect_timeout,
    );
    let result = tokio::select! {
        _ = cancel.cancelled() => return None,
        result = connect => result,
    };
    match result {
        Ok(socket) => Some(socket),
        Err(error) => {
            warn!(tunnel_id = %request.tunnel_id, "tunnel data plane unavailable: {error}");
            None
        }
    }
}

async fn open_target(
    config: &TunnelConfig,
    request: &TunnelRequest,
) -> Result<TcpStream, DialError> {
    if !config.ports.contains(&request.target_port) {
        return Err(DialError::PortNotAllowed);
    }
    let addresses = ssrf::resolve_target(
        &request.target_host,
        request.target_port,
        &config.policy,
        &SystemResolver,
    )
    .await?;
    ssrf::dial(&addresses).await
}

/// Sends the end-of-tunnel signal: `tunnel.error` for failures, then a
/// normal close whose reason names how the tunnel ended. The peer's close
/// reply is awaited so unread inbound bytes cannot reset the connection
/// before the error frame is delivered.
async fn finish<S>(socket: &mut S, tunnel_id: &str, end: RelayEnd)
where
    S: Stream<Item = Result<Message, TungsteniteError>>
        + Sink<Message, Error = TungsteniteError>
        + Unpin,
{
    let reason = match end {
        RelayEnd::TargetClosed => "target_closed",
        RelayEnd::PeerClosed => "peer_closed",
        RelayEnd::Failed(code) => code.as_str(),
    };
    debug!(tunnel_id, reason, "closing jump tunnel");
    let close = async {
        if let RelayEnd::Failed(code) = end {
            let frame = AgentFrame::Error { tunnel_id, code };
            socket.feed(Message::Text(frame.encode().into())).await?;
        }
        socket
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::Normal,
                reason: reason.into(),
            })))
            .await?;
        while let Some(message) = socket.next().await {
            if matches!(message?, Message::Close(_)) {
                break;
            }
        }
        Ok::<(), TungsteniteError>(())
    };
    let _ = time::timeout(CLOSE_TIMEOUT, close).await;
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct RelayLimits {
    pub(crate) idle: Duration,
    pub(crate) lifetime: Duration,
}

/// Relays bytes between `socket` and `target` until either side closes, a
/// limit expires, the peer breaks flow control, or `cancel` fires.
///
/// Control-plane bytes go through an in-memory pipe sized to one window, and
/// a separate task writes them to the target. A slow target therefore never
/// stops this loop from reading credit grants, and credit is returned only
/// after bytes reach the target. Target bytes are read only while send credit
/// remains, so a slow control plane stalls the target read instead of losing
/// data.
pub(crate) async fn relay<S>(
    socket: &mut S,
    target: TcpStream,
    limits: RelayLimits,
    cancel: &CancellationToken,
) -> RelayEnd
where
    S: Stream<Item = Result<Message, TungsteniteError>>
        + Sink<Message, Error = TungsteniteError>
        + Unpin,
{
    let (mut target_read, target_write) = target.into_split();
    let window = usize::try_from(WINDOW_BYTES).expect("the window fits in usize");
    let (mut pipe_in, pipe_out) = tokio::io::duplex(window);
    let (consumed_tx, mut consumed_rx) = mpsc::channel(64);
    let writer = tokio::spawn(write_target(pipe_out, target_write, consumed_tx));

    let mut send = SendCredit::new(WINDOW_BYTES);
    let mut receive = ReceiveWindow::new(WINDOW_BYTES, CREDIT_GRANT_THRESHOLD);
    let mut buffer = vec![0u8; MAX_FRAME_BYTES];
    let lifetime = time::sleep(limits.lifetime);
    let idle = time::sleep(limits.idle);
    tokio::pin!(lifetime, idle);

    let end = loop {
        let sendable = send.sendable(MAX_FRAME_BYTES);
        tokio::select! {
            biased;
            _ = cancel.cancelled() => break RelayEnd::Failed(TunnelErrorCode::AgentShutdown),
            _ = &mut lifetime => break RelayEnd::Failed(TunnelErrorCode::LifetimeExceeded),
            _ = &mut idle => break RelayEnd::Failed(TunnelErrorCode::IdleTimeout),
            consumed = consumed_rx.recv() => {
                let Some(written) = consumed else {
                    break RelayEnd::TargetClosed;
                };
                if let Some(bytes) = receive.consumed(written) {
                    let frame = AgentFrame::Credit { bytes };
                    if socket.send(Message::Text(frame.encode().into())).await.is_err() {
                        break RelayEnd::PeerClosed;
                    }
                }
            }
            message = socket.next() => match message {
                Some(Ok(Message::Binary(data))) => {
                    if data.len() > MAX_FRAME_BYTES {
                        break RelayEnd::Failed(TunnelErrorCode::FrameTooLarge);
                    }
                    if data.is_empty() {
                        continue;
                    }
                    if receive.accept(data.len()).is_err() {
                        break RelayEnd::Failed(TunnelErrorCode::FlowControlViolation);
                    }
                    // The pipe holds one window and accepted bytes never
                    // exceed it, so this write completes without waiting on
                    // the target.
                    if pipe_in.write_all(&data).await.is_err() {
                        break RelayEnd::TargetClosed;
                    }
                    idle.as_mut().reset(time::Instant::now() + limits.idle);
                }
                Some(Ok(Message::Text(text))) => match wire::parse_peer_frame(text.as_str()) {
                    Ok(PeerFrame::Credit(bytes)) => {
                        if send.grant(bytes).is_err() {
                            break RelayEnd::Failed(TunnelErrorCode::FlowControlViolation);
                        }
                    }
                    Ok(PeerFrame::Unknown) => {}
                    Err(code) => break RelayEnd::Failed(code),
                },
                Some(Ok(Message::Close(_))) | None => break RelayEnd::PeerClosed,
                Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
                Some(Err(TungsteniteError::Capacity(_))) => {
                    break RelayEnd::Failed(TunnelErrorCode::FrameTooLarge);
                }
                Some(Err(_)) => break RelayEnd::PeerClosed,
            },
            read = target_read.read(&mut buffer[..sendable]), if sendable > 0 => match read {
                Ok(0) | Err(_) => break RelayEnd::TargetClosed,
                Ok(read) => {
                    send.spend(read);
                    let payload = buffer[..read].to_vec();
                    if socket.send(Message::Binary(payload.into())).await.is_err() {
                        break RelayEnd::PeerClosed;
                    }
                    idle.as_mut().reset(time::Instant::now() + limits.idle);
                }
            },
        }
    };

    drop(pipe_in);
    drop(consumed_rx);
    if end == RelayEnd::PeerClosed {
        // Deliver what the control plane already sent before closing.
        let _ = time::timeout(FLUSH_TIMEOUT, writer).await;
    } else {
        writer.abort();
    }
    end
}

/// Copies control-plane bytes from the pipe to the target and reports each
/// written chunk so credit can be returned.
async fn write_target(
    mut pipe: DuplexStream,
    mut target: OwnedWriteHalf,
    consumed: mpsc::Sender<usize>,
) {
    let mut buffer = vec![0u8; MAX_FRAME_BYTES];
    loop {
        let read = match pipe.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        if target.write_all(&buffer[..read]).await.is_err() {
            return;
        }
        // After the relay ends nobody needs credit, but buffered bytes are
        // still flushed to the target.
        let _ = consumed.send(read).await;
    }
    let _ = target.shutdown().await;
}
