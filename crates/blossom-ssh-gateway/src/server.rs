//! Browser-facing WebSocket server for SSH sessions.
//!
//! The upgrade must target [`SESSION_PATH`] with no query string (tickets
//! never travel in URLs) from an exactly allowlisted `Origin`. The first frame
//! must be `{"type":"auth","ticket":"..."}`; the ticket is verified and
//! consumed, the control plane confirms authority, and only then is the target
//! resolved, dialed, and authenticated. While the session runs, authority is
//! rechecked every [`RECHECK_INTERVAL`]; a refusal or a check slower than
//! [`RECHECK_TIMEOUT`] ends it with `authorization_revoked`.
//!
//! Framing: text frames carry JSON control messages; binary frames carry
//! stream bytes behind a one-byte tag (`0` stdin/stdout, `1` stderr).

use std::fs::File;
use std::future::Future;
use std::io::{self, BufReader};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Context as _;
use async_trait::async_trait;
use futures_util::{Sink, SinkExt as _, Stream, StreamExt as _};
use http::StatusCode;
use russh::client::Msg;
use russh::{Channel, ChannelMsg};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio::time::{self, Instant};
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tracing::{debug, info, warn};

use crate::config::{GatewayArgs, GatewayConfig, TlsFiles};
use crate::control_plane::ControlPlaneClient;
use crate::ssh_client::{
    self, Authenticator, CertificateIssuer, ConnectOptions, HostKeyPins, PtySize, RemoteSigner,
    SessionBinding, SshError,
};
use crate::ssrf::{self, DialError, Resolver, SystemResolver, TargetPolicy};
use crate::ticket::{
    ChannelKind, OriginAllowlist, SessionTicket, TargetAuth, TicketError, TicketVerifier,
};

/// The only WebSocket path the gateway serves.
pub const SESSION_PATH: &str = "/ssh/v1";
/// How often a live session's authority is revalidated.
pub const RECHECK_INTERVAL: Duration = Duration::from_secs(30);
/// How long one revalidation may take before the session is revoked.
pub const RECHECK_TIMEOUT: Duration = Duration::from_secs(10);

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MESSAGE_BYTES: usize = 256 * 1024;
const STREAM_STDOUT: u8 = 0;
const STREAM_STDERR: u8 = 1;
const DEFAULT_TERM: &str = "xterm-256color";
const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;

/// Why the control plane did not confirm a session's authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub(crate) enum AuthorityError {
    #[error("authorization was revoked")]
    Revoked,
    #[error("the control plane could not confirm authorization")]
    Unavailable,
}

/// Revalidates the admin session, role, step-up, and server SSH enablement
/// behind a ticket.
#[async_trait]
pub(crate) trait AuthorityChecker: Send + Sync {
    async fn check(&self, ticket: &SessionTicket) -> Result<(), AuthorityError>;
}

#[derive(Debug, thiserror::Error)]
enum SessionError {
    #[error("no auth frame arrived in time")]
    AuthTimeout,
    #[error("the client violated the session protocol")]
    Protocol,
    #[error(transparent)]
    Ticket(#[from] TicketError),
    #[error("the gateway is at capacity")]
    Capacity,
    #[error("authorization was revoked: {0}")]
    Revoked(AuthorityError),
    #[error("the channel kind is not served over this endpoint")]
    UnsupportedChannel,
    #[error(transparent)]
    Dial(#[from] DialError),
    #[error(transparent)]
    Ssh(#[from] SshError),
    #[error("websocket failure: {0}")]
    WebSocket(#[from] WsError),
}

impl SessionError {
    fn code(&self) -> &'static str {
        match self {
            Self::AuthTimeout => "auth_timeout",
            Self::Protocol => "protocol_violation",
            Self::Ticket(error) => error.code(),
            Self::Capacity => "gateway_busy",
            // An unconfirmable session fails closed exactly like a revoked one.
            Self::Revoked(_) => "authorization_revoked",
            Self::UnsupportedChannel => "unsupported_channel",
            Self::Dial(error) => error.code(),
            Self::Ssh(error) => error.code(),
            Self::WebSocket(_) => "websocket_error",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientFrame {
    Auth {
        ticket: String,
        #[serde(default)]
        cols: Option<u16>,
        #[serde(default)]
        rows: Option<u16>,
    },
    Resize {
        cols: u16,
        rows: u16,
    },
    Eof,
    Close,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerFrame {
    Ready,
    Exit { code: u32 },
    Error { code: &'static str },
}

/// Shared state of a running gateway.
pub(crate) struct Gateway {
    tickets: TicketVerifier,
    origins: OriginAllowlist,
    target_policy: TargetPolicy,
    resolver: Box<dyn Resolver>,
    authority: Arc<dyn AuthorityChecker>,
    certificates: Arc<dyn CertificateIssuer>,
    signer: Arc<dyn RemoteSigner>,
    sessions: Arc<Semaphore>,
}

/// Runs `server-agent gateway` until the process is stopped.
pub async fn run(args: GatewayArgs) -> anyhow::Result<()> {
    let environment = std::env::vars_os().map(|(name, _)| name.to_string_lossy().into_owned());
    let config = GatewayConfig::from_args(args, environment)?;
    let tls = config.tls.as_ref().map(load_tls).transpose()?;
    let control_plane = Arc::new(ControlPlaneClient::new(
        config.control_plane_url,
        config.gateway_id.clone(),
        config.token,
    )?);
    let gateway = Arc::new(Gateway {
        tickets: TicketVerifier::new(config.ticket_public_key, config.gateway_id),
        origins: config.origins,
        target_policy: config.target_policy,
        resolver: Box::new(SystemResolver),
        authority: control_plane.clone(),
        certificates: control_plane.clone(),
        signer: control_plane,
        sessions: Arc::new(Semaphore::new(config.max_sessions)),
    });
    let listener = TcpListener::bind(config.listen)
        .await
        .with_context(|| format!("failed to bind {}", config.listen))?;
    info!(listen = %config.listen, tls = tls.is_some(), "ssh gateway listening");
    serve(gateway, listener, tls).await?;
    Ok(())
}

fn load_tls(files: &TlsFiles) -> anyhow::Result<TlsAcceptor> {
    let certs = rustls_pemfile::certs(&mut BufReader::new(
        File::open(&files.cert).context("failed to open --tls-cert")?,
    ))
    .collect::<Result<Vec<_>, _>>()
    .context("failed to parse --tls-cert")?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(
        File::open(&files.key).context("failed to open --tls-key")?,
    ))
    .context("failed to parse --tls-key")?
    .context("--tls-key contains no private key")?;
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_no_client_auth()
    .with_single_cert(certs, key)
    .context("invalid TLS certificate or key")?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

async fn serve(
    gateway: Arc<Gateway>,
    listener: TcpListener,
    tls: Option<TlsAcceptor>,
) -> io::Result<()> {
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(error) => {
                // Usually descriptor exhaustion; back off instead of spinning.
                warn!(%error, "accept failed");
                time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let gateway = gateway.clone();
        let tls = tls.clone();
        tokio::spawn(async move {
            debug!(%peer, "connection accepted");
            match tls {
                Some(acceptor) => {
                    match time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream)).await {
                        Ok(Ok(stream)) => handle_connection(&gateway, stream).await,
                        _ => debug!(%peer, "tls handshake failed"),
                    }
                }
                None => handle_connection(&gateway, stream).await,
            }
        });
    }
}

/// Accepts the upgrade only for the session path, with no query, from an
/// allowlisted origin.
fn check_upgrade(request: &Request, origins: &OriginAllowlist) -> Result<(), StatusCode> {
    if request.uri().path() != SESSION_PATH {
        return Err(StatusCode::NOT_FOUND);
    }
    if request.uri().query().is_some() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let origin = request
        .headers()
        .get(http::header::ORIGIN)
        .map(|value| value.to_str().map_err(|_| StatusCode::FORBIDDEN))
        .transpose()?;
    origins.check(origin).map_err(|_| StatusCode::FORBIDDEN)
}

async fn handle_connection<S>(gateway: &Gateway, stream: S)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    #[expect(
        clippy::result_large_err,
        reason = "tungstenite's handshake callback fixes the ErrorResponse type"
    )]
    let callback =
        |request: &Request, response: Response| match check_upgrade(request, &gateway.origins) {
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
    let outcome = run_session(gateway, &mut sink, &mut source).await;
    let close = match outcome {
        Ok(()) => CloseFrame {
            code: CloseCode::Normal,
            reason: "".into(),
        },
        Err(error) => {
            info!(code = error.code(), %error, "ssh session ended with an error");
            let _ = send(&mut sink, &ServerFrame::Error { code: error.code() }).await;
            CloseFrame {
                code: CloseCode::Policy,
                reason: error.code().into(),
            }
        }
    };
    let _ = sink.send(Message::Close(Some(close))).await;
}

async fn send<W>(sink: &mut W, frame: &ServerFrame) -> Result<(), SessionError>
where
    W: Sink<Message, Error = WsError> + Unpin,
{
    let text = serde_json::to_string(frame).map_err(|_| SessionError::Protocol)?;
    sink.send(Message::Text(text.into())).await?;
    Ok(())
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

struct AuthFrame {
    ticket: String,
    cols: Option<u16>,
    rows: Option<u16>,
}

/// Reads the first meaningful frame, which must be the auth frame.
async fn read_auth_frame<R>(source: &mut R) -> Result<AuthFrame, SessionError>
where
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    while let Some(message) = source.next().await {
        match message? {
            Message::Text(text) => {
                return match serde_json::from_str::<ClientFrame>(text.as_str()) {
                    Ok(ClientFrame::Auth { ticket, cols, rows }) => {
                        Ok(AuthFrame { ticket, cols, rows })
                    }
                    _ => Err(SessionError::Protocol),
                };
            }
            Message::Ping(_) | Message::Pong(_) => {}
            _ => return Err(SessionError::Protocol),
        }
    }
    Err(SessionError::Protocol)
}

async fn confirm_authority(
    checker: &dyn AuthorityChecker,
    ticket: &SessionTicket,
    timeout: Duration,
) -> Result<(), AuthorityError> {
    time::timeout(timeout, checker.check(ticket))
        .await
        .unwrap_or(Err(AuthorityError::Unavailable))
}

/// Resolves only when authority is lost: a refusal, or no answer within
/// `timeout`, at any `interval` tick.
async fn watch_authority(
    checker: &dyn AuthorityChecker,
    ticket: &SessionTicket,
    interval: Duration,
    timeout: Duration,
) -> AuthorityError {
    let mut ticks = time::interval_at(Instant::now() + interval, interval);
    loop {
        ticks.tick().await;
        if let Err(error) = confirm_authority(checker, ticket, timeout).await {
            return error;
        }
    }
}

async fn run_session<W, R>(
    gateway: &Gateway,
    sink: &mut W,
    source: &mut R,
) -> Result<(), SessionError>
where
    W: Sink<Message, Error = WsError> + Unpin,
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let auth = time::timeout(HANDSHAKE_TIMEOUT, read_auth_frame(source))
        .await
        .map_err(|_| SessionError::AuthTimeout)??;
    let ticket = gateway.tickets.verify(&auth.ticket, unix_now())?;
    let _permit = gateway
        .sessions
        .clone()
        .try_acquire_owned()
        .map_err(|_| SessionError::Capacity)?;
    confirm_authority(gateway.authority.as_ref(), &ticket, RECHECK_TIMEOUT)
        .await
        .map_err(SessionError::Revoked)?;

    let pty_size = match ticket.channel_kind {
        ChannelKind::Pty => Some(PtySize::new(
            auth.cols.unwrap_or(DEFAULT_COLS),
            auth.rows.unwrap_or(DEFAULT_ROWS),
        )?),
        ChannelKind::Exec => None,
        // SFTP is served by its own streaming transport, not terminal framing.
        ChannelKind::Sftp => return Err(SessionError::UnsupportedChannel),
    };
    let pins = HostKeyPins::parse(&ticket.target.pinned_host_keys)?;
    let authenticator = match &ticket.target.auth {
        TargetAuth::Ca => Authenticator::Certificate(gateway.certificates.as_ref()),
        TargetAuth::StaticKey { public_key } => Authenticator::RemoteKey {
            public_key: ssh_client::parse_public_key(public_key)?,
            signer: gateway.signer.as_ref(),
        },
    };
    let addresses = ssrf::resolve_target(
        &ticket.target.host,
        ticket.target.port,
        &gateway.target_policy,
        gateway.resolver.as_ref(),
    )
    .await?;
    let stream = ssrf::dial(&addresses).await?;
    let binding = SessionBinding::from(&ticket);
    let session = ssh_client::connect(
        stream,
        ConnectOptions {
            username: &ticket.target.username,
            pins,
            auth: authenticator,
            binding: &binding,
        },
    )
    .await?;
    let channel = match (pty_size, ticket.command.as_deref()) {
        (Some(size), _) => session.open_pty(size, DEFAULT_TERM).await?,
        (None, Some(command)) => session.open_exec(command).await?,
        (None, None) => return Err(SessionError::Protocol),
    };
    send(sink, &ServerFrame::Ready).await?;
    let revoked = watch_authority(
        gateway.authority.as_ref(),
        &ticket,
        RECHECK_INTERVAL,
        RECHECK_TIMEOUT,
    );
    let result = pump(sink, source, channel, revoked, ticket.channel_kind).await;
    session.close().await;
    result
}

fn tagged(tag: u8, data: &[u8]) -> Message {
    let mut framed = Vec::with_capacity(data.len() + 1);
    framed.push(tag);
    framed.extend_from_slice(data);
    Message::Binary(framed.into())
}

async fn pump<W, R, F>(
    sink: &mut W,
    source: &mut R,
    channel: Channel<Msg>,
    revoked: F,
    kind: ChannelKind,
) -> Result<(), SessionError>
where
    W: Sink<Message, Error = WsError> + Unpin,
    R: Stream<Item = Result<Message, WsError>> + Unpin,
    F: Future<Output = AuthorityError>,
{
    let (mut reader, writer) = channel.split();
    tokio::pin!(revoked);
    loop {
        tokio::select! {
            error = &mut revoked => {
                let _ = writer.close().await;
                return Err(SessionError::Revoked(error));
            }
            message = reader.wait() => match message {
                Some(ChannelMsg::Data { data }) => sink.send(tagged(STREAM_STDOUT, &data)).await?,
                Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                    sink.send(tagged(STREAM_STDERR, &data)).await?;
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    send(sink, &ServerFrame::Exit { code: exit_status }).await?;
                }
                Some(ChannelMsg::Failure) => return Err(SshError::ChannelRefused.into()),
                Some(ChannelMsg::Close) | None => return Ok(()),
                Some(_) => {}
            },
            frame = source.next() => match frame {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => {
                    let _ = writer.close().await;
                    return Ok(());
                }
                Some(Ok(Message::Binary(data))) => match data.first() {
                    Some(&STREAM_STDOUT) => writer
                        .data_bytes(data.slice(1..))
                        .await
                        .map_err(SshError::from)?,
                    _ => return Err(SessionError::Protocol),
                },
                Some(Ok(Message::Text(text))) => {
                    match serde_json::from_str::<ClientFrame>(text.as_str()) {
                        Ok(ClientFrame::Resize { cols, rows }) if kind == ChannelKind::Pty => {
                            let size = PtySize::new(cols, rows)?;
                            writer
                                .window_change(size.cols(), size.rows(), 0, 0)
                                .await
                                .map_err(SshError::from)?;
                        }
                        Ok(ClientFrame::Eof) => writer.eof().await.map_err(SshError::from)?,
                        Ok(ClientFrame::Close) => {
                            let _ = writer.close().await;
                            return Ok(());
                        }
                        _ => return Err(SessionError::Protocol),
                    }
                }
                Some(Ok(_)) => {}
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ticket::tests::{claims, keypair, public_key, sign};
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn origins() -> OriginAllowlist {
        OriginAllowlist::new(["https://blossom.example.com".to_string()]).unwrap()
    }

    fn request(uri: &str, origin: Option<&str>) -> Request {
        let mut builder = http::Request::builder().uri(uri);
        if let Some(origin) = origin {
            builder = builder.header(http::header::ORIGIN, origin);
        }
        builder.body(()).unwrap()
    }

    #[test]
    fn upgrades_require_the_session_path_no_query_and_an_exact_origin() {
        let origins = origins();
        let allowed = Some("https://blossom.example.com");
        assert_eq!(
            check_upgrade(&request("/ssh/v1", allowed), &origins),
            Ok(())
        );
        assert_eq!(
            check_upgrade(&request("/ssh/v1?ticket=abc", allowed), &origins),
            Err(StatusCode::BAD_REQUEST)
        );
        assert_eq!(
            check_upgrade(&request("/other", allowed), &origins),
            Err(StatusCode::NOT_FOUND)
        );
        assert_eq!(
            check_upgrade(
                &request("/ssh/v1", Some("https://evil.example.com")),
                &origins
            ),
            Err(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            check_upgrade(&request("/ssh/v1", None), &origins),
            Err(StatusCode::FORBIDDEN)
        );
    }

    /// Answers the first `allowed` checks with success, then `after`. A
    /// `None` answer never resolves.
    struct ScriptedAuthority {
        allowed: usize,
        after: Option<AuthorityError>,
        calls: AtomicUsize,
    }

    #[async_trait]
    impl AuthorityChecker for ScriptedAuthority {
        async fn check(&self, _ticket: &SessionTicket) -> Result<(), AuthorityError> {
            if self.calls.fetch_add(1, Ordering::SeqCst) < self.allowed {
                return Ok(());
            }
            match self.after {
                Some(error) => Err(error),
                None => std::future::pending().await,
            }
        }
    }

    fn ticket() -> SessionTicket {
        serde_json::from_value(claims("jti_000001")).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn revocation_is_detected_on_the_next_thirty_second_recheck() {
        let authority = ScriptedAuthority {
            allowed: 2,
            after: Some(AuthorityError::Revoked),
            calls: AtomicUsize::new(0),
        };
        let ticket = ticket();
        let started = Instant::now();
        let error = watch_authority(&authority, &ticket, RECHECK_INTERVAL, RECHECK_TIMEOUT).await;
        assert_eq!(error, AuthorityError::Revoked);
        assert_eq!(started.elapsed(), RECHECK_INTERVAL * 3);
    }

    #[tokio::test(start_paused = true)]
    async fn a_recheck_slower_than_ten_seconds_revokes() {
        let authority = ScriptedAuthority {
            allowed: 0,
            after: None,
            calls: AtomicUsize::new(0),
        };
        let ticket = ticket();
        let started = Instant::now();
        let error = watch_authority(&authority, &ticket, RECHECK_INTERVAL, RECHECK_TIMEOUT).await;
        assert_eq!(error, AuthorityError::Unavailable);
        assert_eq!(started.elapsed(), RECHECK_INTERVAL + RECHECK_TIMEOUT);
    }

    struct RefusingPort;

    #[async_trait]
    impl CertificateIssuer for RefusingPort {
        async fn issue(
            &self,
            _: &SessionBinding,
            _: &russh::keys::PublicKey,
        ) -> Result<russh::keys::Certificate, ssh_client::SignerError> {
            Err(ssh_client::SignerError::Rejected)
        }
    }

    #[async_trait]
    impl RemoteSigner for RefusingPort {
        async fn sign(
            &self,
            _: ssh_client::SignRequest<'_>,
        ) -> Result<Vec<u8>, ssh_client::SignerError> {
            Err(ssh_client::SignerError::Rejected)
        }
    }

    fn gateway(authority: Arc<dyn AuthorityChecker>) -> Gateway {
        let keypair = keypair();
        Gateway {
            tickets: TicketVerifier::new(public_key(&keypair), "gw_test".to_string()),
            origins: origins(),
            target_policy: TargetPolicy::default(),
            resolver: Box::new(SystemResolver),
            authority,
            certificates: Arc::new(RefusingPort),
            signer: Arc::new(RefusingPort),
            sessions: Arc::new(Semaphore::new(1)),
        }
    }

    /// Feeds `frames` to a session and returns its outcome; sent frames are
    /// discarded.
    async fn session_outcome(gateway: &Gateway, frames: Vec<Message>) -> Result<(), SessionError> {
        let mut source = futures_util::stream::iter(frames.into_iter().map(Ok));
        let mut sink = futures_util::sink::drain()
            .sink_map_err(|never: std::convert::Infallible| -> WsError { match never {} });
        run_session(gateway, &mut sink, &mut source).await
    }

    fn auth_frame(ticket: &str) -> Message {
        Message::Text(
            serde_json::json!({ "type": "auth", "ticket": ticket })
                .to_string()
                .into(),
        )
    }

    fn allow_all() -> Arc<dyn AuthorityChecker> {
        Arc::new(ScriptedAuthority {
            allowed: usize::MAX,
            after: None,
            calls: AtomicUsize::new(0),
        })
    }

    #[tokio::test]
    async fn the_first_frame_must_be_an_auth_frame() {
        let gateway = gateway(allow_all());
        let outcome =
            session_outcome(&gateway, vec![Message::Binary(vec![0, b'l', b's'].into())]).await;
        assert!(matches!(outcome, Err(SessionError::Protocol)));
        let outcome = session_outcome(
            &gateway,
            vec![Message::Text(
                r#"{"type":"resize","cols":1,"rows":1}"#.into(),
            )],
        )
        .await;
        assert!(matches!(outcome, Err(SessionError::Protocol)));
    }

    #[tokio::test]
    async fn a_replayed_ticket_is_refused_before_any_dial() {
        let gateway = gateway(allow_all());
        let keypair = keypair();
        let mut target = claims("jti_replay01");
        target["exp"] = serde_json::json!(unix_now() + 60);
        // The target is loopback, so reaching the dialer would fail with
        // `target_blocked`; the first attempt proves the ticket verified.
        target["target"]["host"] = serde_json::json!("127.0.0.1");
        let token = sign(&keypair, &serde_json::json!({ "alg": "EdDSA" }), &target);
        let first = session_outcome(&gateway, vec![auth_frame(&token)]).await;
        assert!(matches!(
            first,
            Err(SessionError::Dial(DialError::Blocked(_)))
        ));
        let second = session_outcome(&gateway, vec![auth_frame(&token)]).await;
        assert!(matches!(
            second,
            Err(SessionError::Ticket(TicketError::Replayed))
        ));
    }

    #[tokio::test]
    async fn an_unconfirmed_session_is_revoked_before_dialing() {
        let gateway = gateway(Arc::new(ScriptedAuthority {
            allowed: 0,
            after: Some(AuthorityError::Revoked),
            calls: AtomicUsize::new(0),
        }));
        let keypair = keypair();
        let mut target = claims("jti_revoke01");
        target["exp"] = serde_json::json!(unix_now() + 60);
        let token = sign(&keypair, &serde_json::json!({ "alg": "EdDSA" }), &target);
        let outcome = session_outcome(&gateway, vec![auth_frame(&token)]).await;
        let Err(error) = outcome else {
            panic!("a revoked session must not start");
        };
        assert_eq!(error.code(), "authorization_revoked");
    }
}
