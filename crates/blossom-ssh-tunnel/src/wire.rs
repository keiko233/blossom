//! The `blossom-tunnel.v1` data-plane wire format.
//!
//! Each tunnel is one WebSocket to `<AGENT_URL>/agent/tunnel/ws` (for
//! example `wss://panel.example.com/api/agent/tunnel/ws`), separate from the
//! control session. Binary messages carry opaque target bytes, 1 to
//! [`MAX_FRAME_BYTES`] per message, in both directions. Text messages carry
//! the JSON control frames below. Unknown text frame types are ignored so a
//! newer control plane never breaks an older agent.

use std::fmt;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::tungstenite::error::{Error as TungsteniteError, ProtocolError};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::header::{
    AUTHORIZATION, SEC_WEBSOCKET_PROTOCOL, USER_AGENT,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async_tls_with_config};

use blossom_ws_core::{BearerSource, web_socket_config, ws_url};

/// The subprotocol the agent offers and requires to see echoed.
pub const SUBPROTOCOL: &str = "blossom-tunnel.v1";
/// Header carrying the tunnel identifier from `tunnel.request`.
pub const TUNNEL_ID_HEADER: &str = "x-blossom-tunnel-id";
/// Header carrying the single-use `tunnelToken` from `tunnel.request`.
pub const TUNNEL_TOKEN_HEADER: &str = "x-blossom-tunnel-token";
/// Initial send credit each side holds, in payload bytes.
pub const WINDOW_BYTES: u32 = 256 * 1024;
/// Largest binary payload in one message.
pub const MAX_FRAME_BYTES: usize = 32 * 1024;
/// The receiver returns credit once this many consumed bytes accumulate.
pub(crate) const CREDIT_GRANT_THRESHOLD: u32 = WINDOW_BYTES / 4;
/// Ceiling tungstenite enforces before the relay sees a message; binary
/// payloads are held to [`MAX_FRAME_BYTES`] by the relay itself.
const MAX_MESSAGE_BYTES: usize = 64 * 1024;

const PATH_SUFFIX: &str = "/agent/ws";
const TUNNEL_PATH: &str = "/agent/tunnel/ws";

/// Builds the data-plane URL from the `/api`-prefixed agent base URL.
///
/// `https://panel.example.com/api` -> `wss://panel.example.com/api/agent/tunnel/ws`.
pub(crate) fn tunnel_ws_url(base_url: &str) -> Result<String, String> {
    let control = ws_url(base_url).map_err(|error| error.to_string())?;
    let prefix = control
        .strip_suffix(PATH_SUFFIX)
        .ok_or_else(|| format!("unexpected agent websocket URL {control}"))?;
    Ok(format!("{prefix}{TUNNEL_PATH}"))
}

/// Why a tunnel failed. Sent as `tunnel.error.code` and used as the close
/// reason; never carries remote banners or other target-controlled text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelErrorCode {
    CapacityExceeded,
    PortNotAllowed,
    InvalidHost,
    ObfuscatedAddress,
    InvalidPort,
    TargetBlocked,
    ResolveFailed,
    ConnectTimeout,
    ConnectFailed,
    BannerMismatch,
    BannerTimeout,
    IdleTimeout,
    LifetimeExceeded,
    FlowControlViolation,
    FrameTooLarge,
    ProtocolError,
    AgentShutdown,
}

impl TunnelErrorCode {
    /// The wire spelling, also used as the WebSocket close reason.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CapacityExceeded => "capacity_exceeded",
            Self::PortNotAllowed => "port_not_allowed",
            Self::InvalidHost => "invalid_host",
            Self::ObfuscatedAddress => "obfuscated_address",
            Self::InvalidPort => "invalid_port",
            Self::TargetBlocked => "target_blocked",
            Self::ResolveFailed => "resolve_failed",
            Self::ConnectTimeout => "connect_timeout",
            Self::ConnectFailed => "connect_failed",
            Self::BannerMismatch => "banner_mismatch",
            Self::BannerTimeout => "banner_timeout",
            Self::IdleTimeout => "idle_timeout",
            Self::LifetimeExceeded => "lifetime_exceeded",
            Self::FlowControlViolation => "flow_control_violation",
            Self::FrameTooLarge => "frame_too_large",
            Self::ProtocolError => "protocol_error",
            Self::AgentShutdown => "agent_shutdown",
        }
    }
}

impl fmt::Display for TunnelErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Text frames the agent sends.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type")]
pub(crate) enum AgentFrame<'a> {
    /// The target accepted the connection and presented `SSH-2.0-`. Relaying
    /// starts with the target's identification line as the first bytes.
    #[serde(rename = "tunnel.ready", rename_all = "camelCase")]
    Ready {
        tunnel_id: &'a str,
        window: u32,
        max_frame_bytes: usize,
    },
    /// `bytes` more payload may be sent to the agent.
    #[serde(rename = "tunnel.credit")]
    Credit { bytes: u32 },
    /// The tunnel failed; the agent closes the socket next.
    #[serde(rename = "tunnel.error", rename_all = "camelCase")]
    Error {
        tunnel_id: &'a str,
        code: TunnelErrorCode,
    },
}

impl AgentFrame<'_> {
    pub(crate) fn encode(&self) -> String {
        serde_json::to_string(self).expect("agent tunnel frames always serialize")
    }
}

/// A text frame from the control plane, as far as the agent understands it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PeerFrame {
    Credit(u32),
    Unknown,
}

#[derive(Deserialize)]
struct PeerEnvelope {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    bytes: Option<u64>,
}

/// Parses a control-plane text frame. Malformed JSON, or a `tunnel.credit`
/// without a positive 32-bit `bytes`, is a protocol error.
pub(crate) fn parse_peer_frame(text: &str) -> Result<PeerFrame, TunnelErrorCode> {
    let envelope: PeerEnvelope =
        serde_json::from_str(text).map_err(|_| TunnelErrorCode::ProtocolError)?;
    match envelope.kind.as_str() {
        "tunnel.credit" => envelope
            .bytes
            .and_then(|bytes| u32::try_from(bytes).ok())
            .filter(|bytes| *bytes > 0)
            .map(PeerFrame::Credit)
            .ok_or(TunnelErrorCode::ProtocolError),
        _ => Ok(PeerFrame::Unknown),
    }
}

/// A data-plane WebSocket.
pub(crate) type DataPlane = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Why the data-plane upgrade failed. Nothing can be reported to the control
/// plane in this case; it times the tunnel out.
#[derive(Debug, thiserror::Error)]
pub(crate) enum ConnectError {
    #[error("agent bearer unavailable: {0}")]
    Auth(String),
    #[error("tunnel header value is not valid")]
    InvalidHeader,
    #[error("data-plane URL is invalid")]
    InvalidUrl,
    #[error("data-plane upgrade timed out")]
    Timeout,
    #[error("data-plane upgrade rejected with HTTP {0}")]
    Rejected(u16),
    #[error("control plane did not echo the {SUBPROTOCOL} subprotocol")]
    SubprotocolMismatch,
    #[error("data-plane connection failed: {0}")]
    Io(String),
}

/// Opens the data-plane socket for one tunnel, presenting the agent's bearer
/// and the tunnel's single-use token. Both header values are marked
/// sensitive so they never reach logs.
pub(crate) async fn connect(
    url: &str,
    auth: &dyn BearerSource,
    tunnel_id: &str,
    tunnel_token: &str,
    timeout: Duration,
) -> Result<DataPlane, ConnectError> {
    let bearer = auth
        .bearer()
        .await
        .map_err(|error| ConnectError::Auth(error.describe()))?;
    let mut request = url
        .into_client_request()
        .map_err(|_| ConnectError::InvalidUrl)?;
    let headers = request.headers_mut();
    headers.insert(AUTHORIZATION, bearer.header.header_value());
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(concat!("blossom-server-agent/", env!("CARGO_PKG_VERSION"))),
    );
    headers.insert(
        SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static(SUBPROTOCOL),
    );
    let id = HeaderValue::from_str(tunnel_id).map_err(|_| ConnectError::InvalidHeader)?;
    headers.insert(TUNNEL_ID_HEADER, id);
    let mut token = HeaderValue::from_str(tunnel_token).map_err(|_| ConnectError::InvalidHeader)?;
    token.set_sensitive(true);
    headers.insert(TUNNEL_TOKEN_HEADER, token);

    let handshake = tokio::time::timeout(
        timeout,
        connect_async_tls_with_config(
            request,
            Some(web_socket_config(MAX_MESSAGE_BYTES)),
            true,
            None,
        ),
    )
    .await
    .map_err(|_| ConnectError::Timeout)?;
    let (stream, response) = match handshake {
        Ok(pair) => pair,
        Err(TungsteniteError::Http(response)) => {
            return Err(ConnectError::Rejected(response.status().as_u16()));
        }
        Err(TungsteniteError::Protocol(ProtocolError::SecWebSocketSubProtocolError(_))) => {
            return Err(ConnectError::SubprotocolMismatch);
        }
        Err(error) => return Err(ConnectError::Io(error.to_string())),
    };
    let echoed = response
        .headers()
        .get(SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok());
    if echoed != Some(SUBPROTOCOL) {
        return Err(ConnectError::SubprotocolMismatch);
    }
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tunnel_url_follows_the_control_websocket_scheme() {
        assert_eq!(
            tunnel_ws_url("https://panel.example.com/api/").unwrap(),
            "wss://panel.example.com/api/agent/tunnel/ws"
        );
        assert_eq!(
            tunnel_ws_url("http://localhost:3000/api").unwrap(),
            "ws://localhost:3000/api/agent/tunnel/ws"
        );
        assert!(tunnel_ws_url("ftp://panel.example.com/api").is_err());
    }

    #[test]
    fn agent_frames_use_the_documented_json_shape() {
        let ready = AgentFrame::Ready {
            tunnel_id: "tun-1",
            window: WINDOW_BYTES,
            max_frame_bytes: MAX_FRAME_BYTES,
        };
        assert_eq!(
            ready.encode(),
            r#"{"type":"tunnel.ready","tunnelId":"tun-1","window":262144,"maxFrameBytes":32768}"#
        );
        assert_eq!(
            AgentFrame::Credit { bytes: 65_536 }.encode(),
            r#"{"type":"tunnel.credit","bytes":65536}"#
        );
        assert_eq!(
            AgentFrame::Error {
                tunnel_id: "tun-1",
                code: TunnelErrorCode::BannerMismatch,
            }
            .encode(),
            r#"{"type":"tunnel.error","tunnelId":"tun-1","code":"banner_mismatch"}"#
        );
    }

    #[test]
    fn peer_frames_accept_credit_and_ignore_future_types() {
        assert_eq!(
            parse_peer_frame(r#"{"type":"tunnel.credit","bytes":4096}"#),
            Ok(PeerFrame::Credit(4096))
        );
        assert_eq!(
            parse_peer_frame(r#"{"type":"tunnel.future","x":1}"#),
            Ok(PeerFrame::Unknown)
        );
        for bad in [
            "not json",
            r#"{"bytes":1}"#,
            r#"{"type":"tunnel.credit"}"#,
            r#"{"type":"tunnel.credit","bytes":0}"#,
            r#"{"type":"tunnel.credit","bytes":4294967296}"#,
        ] {
            assert_eq!(
                parse_peer_frame(bad),
                Err(TunnelErrorCode::ProtocolError),
                "{bad}"
            );
        }
    }

    #[test]
    fn error_codes_serialize_as_their_wire_spelling() {
        for code in [
            TunnelErrorCode::CapacityExceeded,
            TunnelErrorCode::PortNotAllowed,
            TunnelErrorCode::TargetBlocked,
            TunnelErrorCode::FlowControlViolation,
            TunnelErrorCode::AgentShutdown,
        ] {
            assert_eq!(
                serde_json::to_value(code).unwrap(),
                serde_json::Value::String(code.as_str().to_string())
            );
        }
    }
}
