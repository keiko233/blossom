//! `russh` SSH client with pinned host keys and key-free authentication.
//!
//! The gateway never holds a long-term private key. It authenticates either
//! with a short-lived SSH CA user certificate issued by the control plane for
//! an ephemeral in-memory Ed25519 key, or by forwarding the `userauth`
//! signature payload to the control plane ([`RemoteSigner`]) for hosts that
//! still use a static key. Host-key negotiation is restricted to the pinned
//! keys' algorithms and any other key hard-blocks the connection.

use std::borrow::Cow;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use russh::client::{self, Msg};
use russh::keys::agent::AgentIdentity;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::{Algorithm, Certificate, HashAlg, PrivateKey, PublicKey, PublicKeyOrCertificate};
use russh::{Channel, ChannelMsg, ChannelStream, Preferred};
use russh_sftp::client::SftpSession;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time;
use zeroize::Zeroizing;

const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const INACTIVITY_TIMEOUT: Duration = Duration::from_secs(600);
/// Largest PTY dimension accepted from a browser.
const MAX_PTY_DIMENSION: u16 = 1000;

/// Identifies the gateway session a signing or certificate request belongs
/// to, so the control plane can check the active ticket before signing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionBinding {
    pub jti: String,
    pub server_id: String,
    pub auth_session_id: String,
}

/// A remote `userauth` signature request for a static key.
#[derive(Debug)]
pub struct SignRequest<'a> {
    pub binding: &'a SessionBinding,
    pub public_key: &'a PublicKey,
    pub hash_alg: Option<HashAlg>,
    /// The exact RFC 4252 §7 data to sign; it begins with the SSH session id.
    pub payload: &'a [u8],
}

/// A control-plane signing failure.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SignerError {
    #[error("the control plane signer is unavailable")]
    Unavailable,
    #[error("the control plane refused to sign")]
    Rejected,
    #[error("the control plane returned an invalid response")]
    InvalidResponse,
}

/// Signs `userauth` payloads with a key that never leaves the control plane.
#[async_trait]
pub trait RemoteSigner: Send + Sync {
    /// Returns the SSH signature blob: `string(algorithm) || string(signature)`.
    async fn sign(&self, request: SignRequest<'_>) -> Result<Vec<u8>, SignerError>;
}

/// Issues short-lived SSH CA user certificates for ephemeral public keys.
#[async_trait]
pub trait CertificateIssuer: Send + Sync {
    async fn issue(
        &self,
        binding: &SessionBinding,
        public_key: &PublicKey,
    ) -> Result<Certificate, SignerError>;
}

/// A normalized SSH failure. [`SshError::code`] is safe to show a browser.
#[derive(Debug, thiserror::Error)]
pub enum SshError {
    #[error("pinned host keys are missing or invalid")]
    InvalidPins,
    #[error("the server host key does not match any pinned key")]
    HostKeyMismatch,
    #[error("the static public key is invalid")]
    InvalidPublicKey,
    #[error("the issued certificate does not match the session key")]
    CertificateMismatch,
    #[error("ssh authentication was rejected")]
    AuthRejected,
    #[error("remote signing failed: {0}")]
    Signer(#[from] SignerError),
    #[error("ssh protocol error: {0}")]
    Protocol(#[from] russh::Error),
    #[error("the ssh channel request was refused")]
    ChannelRefused,
    #[error("the ssh command timed out")]
    Timeout,
    #[error("the ssh command output exceeded its limit")]
    OutputTooLarge,
    #[error("invalid pty dimensions")]
    InvalidPtySize,
    #[error("sftp failed: {0}")]
    Sftp(#[from] russh_sftp::client::error::Error),
}

impl From<russh::SendError> for SshError {
    fn from(_: russh::SendError) -> Self {
        Self::Protocol(russh::Error::SendError)
    }
}

impl SshError {
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidPins => "host_key_pins_invalid",
            Self::HostKeyMismatch => "host_key_mismatch",
            Self::InvalidPublicKey | Self::CertificateMismatch => "credential_invalid",
            Self::AuthRejected => "auth_rejected",
            Self::Signer(_) => "signer_failed",
            Self::Protocol(_) => "ssh_protocol_error",
            Self::ChannelRefused => "channel_refused",
            Self::Timeout => "timeout",
            Self::OutputTooLarge => "output_too_large",
            Self::InvalidPtySize => "invalid_pty_size",
            Self::Sftp(_) => "sftp_failed",
        }
    }
}

/// The pinned host keys of one target, across all of its algorithms.
#[derive(Debug, Clone)]
pub struct HostKeyPins {
    keys: Vec<PublicKey>,
}

impl HostKeyPins {
    /// Parses OpenSSH public key lines (`ssh-ed25519 AAAA... [comment]`).
    pub fn parse<S: AsRef<str>>(lines: &[S]) -> Result<Self, SshError> {
        let keys = lines
            .iter()
            .map(|line| PublicKey::from_openssh(line.as_ref().trim()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| SshError::InvalidPins)?;
        if keys.is_empty() {
            return Err(SshError::InvalidPins);
        }
        Ok(Self { keys })
    }

    /// The host-key algorithms to offer: only those of pinned keys. RSA keys
    /// are offered with SHA-2 signatures only.
    #[must_use]
    pub fn algorithms(&self) -> Vec<Algorithm> {
        let mut algorithms = Vec::new();
        for key in &self.keys {
            let offered = match key.algorithm() {
                Algorithm::Rsa { .. } => vec![
                    Algorithm::Rsa {
                        hash: Some(HashAlg::Sha512),
                    },
                    Algorithm::Rsa {
                        hash: Some(HashAlg::Sha256),
                    },
                ],
                other => vec![other],
            };
            for algorithm in offered {
                if !algorithms.contains(&algorithm) {
                    algorithms.push(algorithm);
                }
            }
        }
        algorithms
    }

    /// Whether the presented key is pinned. Host certificates are refused:
    /// trust comes from out-of-band pins, never from a host CA.
    #[must_use]
    pub fn matches(&self, presented: &PublicKeyOrCertificate) -> bool {
        match presented {
            PublicKeyOrCertificate::PublicKey { key, .. } => self
                .keys
                .iter()
                .any(|pinned| pinned.key_data() == key.key_data()),
            PublicKeyOrCertificate::Certificate(_) => false,
        }
    }
}

/// The `russh` handler: accepts only pinned host keys and never surfaces the
/// server's authentication banner.
pub(crate) struct PinnedHostKeyHandler {
    pins: HostKeyPins,
}

impl client::Handler for PinnedHostKeyHandler {
    type Error = SshError;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        if self.pins.matches(server_public_key) {
            Ok(true)
        } else {
            Err(SshError::HostKeyMismatch)
        }
    }
}

/// How to authenticate to the target.
pub enum Authenticator<'a> {
    /// An ephemeral key plus a control-plane-issued CA user certificate.
    Certificate(&'a dyn CertificateIssuer),
    /// A static key whose signatures come from the control plane.
    RemoteKey {
        public_key: PublicKey,
        signer: &'a dyn RemoteSigner,
    },
}

/// Inputs for [`connect`].
pub struct ConnectOptions<'a> {
    pub username: &'a str,
    pub pins: HostKeyPins,
    pub auth: Authenticator<'a>,
    pub binding: &'a SessionBinding,
}

/// Parses the OpenSSH public key a static-key ticket names.
pub(crate) fn parse_public_key(line: &str) -> Result<PublicKey, SshError> {
    PublicKey::from_openssh(line.trim()).map_err(|_| SshError::InvalidPublicKey)
}

/// Runs the SSH handshake over an already verified stream and authenticates.
pub async fn connect<S>(stream: S, options: ConnectOptions<'_>) -> Result<SshSession, SshError>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let config = client::Config {
        preferred: Preferred {
            key: Cow::Owned(options.pins.algorithms()),
            ..Preferred::default()
        },
        keepalive_interval: Some(KEEPALIVE_INTERVAL),
        inactivity_timeout: Some(INACTIVITY_TIMEOUT),
        nodelay: true,
        ..client::Config::default()
    };
    let handler = PinnedHostKeyHandler { pins: options.pins };
    let mut handle = client::connect_stream(Arc::new(config), stream, handler).await?;
    let result = match options.auth {
        Authenticator::Certificate(issuer) => {
            let mut seed = Zeroizing::new([0u8; 32]);
            getrandom::fill(seed.as_mut()).map_err(|_| SshError::AuthRejected)?;
            let key = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
            let certificate = issuer.issue(options.binding, key.public_key()).await?;
            if certificate.public_key() != key.public_key().key_data() {
                return Err(SshError::CertificateMismatch);
            }
            handle
                .authenticate_openssh_cert(options.username, Arc::new(key), certificate)
                .await?
        }
        Authenticator::RemoteKey { public_key, signer } => {
            let hash_alg = match public_key.algorithm() {
                Algorithm::Rsa { .. } => handle.best_supported_rsa_hash().await?.flatten(),
                _ => None,
            };
            let mut adapter = RemoteSigning {
                signer,
                binding: options.binding,
            };
            handle
                .authenticate_publickey_with(options.username, public_key, hash_alg, &mut adapter)
                .await?
        }
    };
    if !result.success() {
        return Err(SshError::AuthRejected);
    }
    Ok(SshSession { handle })
}

/// Bridges [`RemoteSigner`] into the `russh` signer callback.
struct RemoteSigning<'a> {
    signer: &'a dyn RemoteSigner,
    binding: &'a SessionBinding,
}

impl russh::Signer for RemoteSigning<'_> {
    type Error = SshError;

    async fn auth_sign(
        &mut self,
        key: &AgentIdentity,
        hash_alg: Option<HashAlg>,
        to_sign: Vec<u8>,
    ) -> Result<Vec<u8>, Self::Error> {
        let AgentIdentity::PublicKey { key, .. } = key else {
            return Err(SshError::InvalidPublicKey);
        };
        let blob = self
            .signer
            .sign(SignRequest {
                binding: self.binding,
                public_key: key,
                hash_alg,
                payload: &to_sign,
            })
            .await?;
        append_signature(to_sign, &blob)
    }
}

/// Appends `string(blob)` to the signed data, which is the layout `russh`
/// expects back from a signer, after checking the blob's own framing.
fn append_signature(mut data: Vec<u8>, blob: &[u8]) -> Result<Vec<u8>, SshError> {
    let invalid = || SshError::Signer(SignerError::InvalidResponse);
    let read_string = |input: &[u8]| -> Option<usize> {
        let length = u32::from_be_bytes(input.get(..4)?.try_into().ok()?) as usize;
        input.get(4..4 + length).map(|_| 4 + length)
    };
    let algorithm_end = read_string(blob).ok_or_else(invalid)?;
    let signature_end = read_string(&blob[algorithm_end..]).ok_or_else(invalid)?;
    if algorithm_end + signature_end != blob.len() {
        return Err(invalid());
    }
    let length = u32::try_from(blob.len()).map_err(|_| invalid())?;
    data.extend_from_slice(&length.to_be_bytes());
    data.extend_from_slice(blob);
    Ok(data)
}

/// Validated PTY dimensions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PtySize {
    cols: u16,
    rows: u16,
}

impl PtySize {
    pub fn new(cols: u16, rows: u16) -> Result<Self, SshError> {
        let valid = |value: u16| (1..=MAX_PTY_DIMENSION).contains(&value);
        if valid(cols) && valid(rows) {
            Ok(Self { cols, rows })
        } else {
            Err(SshError::InvalidPtySize)
        }
    }

    #[must_use]
    pub fn cols(&self) -> u32 {
        u32::from(self.cols)
    }

    #[must_use]
    pub fn rows(&self) -> u32 {
        u32::from(self.rows)
    }
}

/// Bounds for a buffered [`SshSession::exec`].
#[derive(Debug, Clone, Copy)]
pub struct ExecLimits {
    pub timeout: Duration,
    pub max_output_bytes: usize,
}

/// The buffered result of a non-interactive command.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_status: Option<u32>,
}

/// An authenticated SSH connection.
pub struct SshSession {
    handle: client::Handle<PinnedHostKeyHandler>,
}

impl SshSession {
    /// Runs `command`, writes `stdin` then EOF, and buffers bounded output.
    pub async fn exec(
        &self,
        command: &str,
        stdin: Option<&[u8]>,
        limits: ExecLimits,
    ) -> Result<ExecOutput, SshError> {
        let mut channel = self.open_exec(command).await?;
        if let Some(input) = stdin {
            channel.data_bytes(input.to_vec()).await?;
        }
        channel.eof().await?;
        let mut output = ExecOutput::default();
        let collect = async {
            while let Some(message) = channel.wait().await {
                let (stream, data) = match message {
                    ChannelMsg::Data { data } => (&mut output.stdout, data),
                    ChannelMsg::ExtendedData { data, ext: 1 } => (&mut output.stderr, data),
                    ChannelMsg::ExitStatus { exit_status } => {
                        output.exit_status = Some(exit_status);
                        continue;
                    }
                    ChannelMsg::Failure => return Err(SshError::ChannelRefused),
                    _ => continue,
                };
                if stream.len() + data.len() > limits.max_output_bytes {
                    return Err(SshError::OutputTooLarge);
                }
                stream.extend_from_slice(&data);
            }
            Ok(())
        };
        time::timeout(limits.timeout, collect)
            .await
            .map_err(|_| SshError::Timeout)??;
        Ok(output)
    }

    /// Opens a session channel running `command` for streaming use.
    pub async fn open_exec(&self, command: &str) -> Result<Channel<Msg>, SshError> {
        let channel = self.handle.channel_open_session().await?;
        channel.exec(true, command).await?;
        Ok(channel)
    }

    /// Opens an interactive login shell on a pseudo-terminal.
    pub async fn open_pty(&self, size: PtySize, term: &str) -> Result<Channel<Msg>, SshError> {
        let channel = self.handle.channel_open_session().await?;
        channel
            .request_pty(true, term, size.cols(), size.rows(), 0, 0, &[])
            .await?;
        channel.request_shell(true).await?;
        Ok(channel)
    }

    /// Starts the `sftp` subsystem as the login user (never via sudo).
    pub async fn open_sftp(&self) -> Result<SftpSession, SshError> {
        let channel = self.handle.channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        Ok(SftpSession::new(channel.into_stream()).await?)
    }

    /// Opens a `direct-tcpip` channel to `host:port` as seen from the target.
    pub async fn direct_tcpip(
        &self,
        host: &str,
        port: u16,
    ) -> Result<ChannelStream<Msg>, SshError> {
        let channel = self
            .handle
            .channel_open_direct_tcpip(host, u32::from(port), "127.0.0.1", 0)
            .await?;
        Ok(channel.into_stream())
    }

    /// Ends the connection with a normal disconnect.
    pub async fn close(self) {
        let _ = self
            .handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::{self, Auth, Server as _};
    use std::sync::Mutex;
    use tokio::io::duplex;

    fn host_key(seed: u8) -> PrivateKey {
        PrivateKey::from(Ed25519Keypair::from_seed(&[seed; 32]))
    }

    fn openssh(key: &PrivateKey) -> String {
        key.public_key().to_openssh().expect("public key encodes")
    }

    fn binding() -> SessionBinding {
        SessionBinding {
            jti: "jti_000001".to_string(),
            server_id: "srv_1".to_string(),
            auth_session_id: "ses_1".to_string(),
        }
    }

    #[test]
    fn pins_restrict_negotiated_algorithms() {
        let pins = HostKeyPins::parse(&[openssh(&host_key(1))]).unwrap();
        assert_eq!(pins.algorithms(), vec![Algorithm::Ed25519]);
        assert!(matches!(
            HostKeyPins::parse::<&str>(&[]),
            Err(SshError::InvalidPins)
        ));
        assert!(matches!(
            HostKeyPins::parse(&["ssh-ed25519 not-base64"]),
            Err(SshError::InvalidPins)
        ));
    }

    #[test]
    fn only_pinned_keys_match() {
        let pinned = host_key(1);
        let pins = HostKeyPins::parse(&[openssh(&pinned)]).unwrap();
        let presented = |key: &PrivateKey| PublicKeyOrCertificate::PublicKey {
            key: key.public_key().clone(),
            hash_alg: None,
        };
        assert!(pins.matches(&presented(&pinned)));
        assert!(!pins.matches(&presented(&host_key(2))));
    }

    #[test]
    fn signature_blobs_are_framed_and_validated() {
        let mut blob = Vec::new();
        for part in [&b"ssh-ed25519"[..], &[0xab; 64][..]] {
            blob.extend_from_slice(&(part.len() as u32).to_be_bytes());
            blob.extend_from_slice(part);
        }
        let signed = append_signature(b"data".to_vec(), &blob).unwrap();
        assert_eq!(&signed[..4], b"data");
        assert_eq!(&signed[4..8], &(blob.len() as u32).to_be_bytes());
        assert_eq!(&signed[8..], &blob[..]);

        let mut trailing = blob.clone();
        trailing.push(0);
        assert!(append_signature(Vec::new(), &trailing).is_err());
        assert!(append_signature(Vec::new(), &blob[..10]).is_err());
    }

    #[test]
    fn pty_dimensions_are_bounded() {
        assert!(PtySize::new(80, 24).is_ok());
        assert!(PtySize::new(0, 24).is_err());
        assert!(PtySize::new(80, MAX_PTY_DIMENSION + 1).is_err());
    }

    /// A minimal russh server accepting one fixed client public key.
    #[derive(Clone)]
    struct TestServer {
        accepted: PublicKey,
        authenticated: Arc<Mutex<bool>>,
    }

    impl server::Server for TestServer {
        type Handler = Self;
        fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
            self.clone()
        }
    }

    impl server::Handler for TestServer {
        type Error = russh::Error;

        async fn auth_publickey(
            &mut self,
            _user: &str,
            key: server::VerifiedPublicKey<'_>,
        ) -> Result<Auth, Self::Error> {
            if key.public_key.key_data() == self.accepted.key_data() {
                *self.authenticated.lock().unwrap() = true;
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }
    }

    /// Signs locally in the test only, standing in for the control plane.
    struct LocalSigner(PrivateKey);

    #[async_trait]
    impl RemoteSigner for LocalSigner {
        async fn sign(&self, request: SignRequest<'_>) -> Result<Vec<u8>, SignerError> {
            use russh::keys::signature::Signer as _;
            assert_eq!(request.binding, &binding());
            let signature: russh::keys::ssh_key::Signature = self
                .0
                .try_sign(request.payload)
                .map_err(|_| SignerError::Rejected)?;
            let mut blob = Vec::new();
            for part in [
                signature.algorithm().as_str().as_bytes(),
                signature.as_bytes(),
            ] {
                blob.extend_from_slice(&(part.len() as u32).to_be_bytes());
                blob.extend_from_slice(part);
            }
            Ok(blob)
        }
    }

    async fn start_server(
        host: PrivateKey,
        client: PublicKey,
    ) -> (tokio::io::DuplexStream, Arc<Mutex<bool>>) {
        let (client_end, server_end) = duplex(64 * 1024);
        let authenticated = Arc::new(Mutex::new(false));
        let mut server = TestServer {
            accepted: client,
            authenticated: authenticated.clone(),
        };
        let config = Arc::new(server::Config {
            keys: vec![host],
            ..server::Config::default()
        });
        let handler = server.new_client(None);
        tokio::spawn(async move {
            if let Ok(session) = server::run_stream(config, server_end, handler).await {
                let _ = session.await;
            }
        });
        (client_end, authenticated)
    }

    #[tokio::test]
    async fn remote_signing_authenticates_against_a_pinned_host() {
        let host = host_key(1);
        let pins = HostKeyPins::parse(&[openssh(&host)]).unwrap();
        let static_key = host_key(3);
        let (stream, authenticated) = start_server(host, static_key.public_key().clone()).await;
        let signer = LocalSigner(static_key.clone());
        let binding = binding();
        let session = connect(
            stream,
            ConnectOptions {
                username: "blossom-ops",
                pins,
                auth: Authenticator::RemoteKey {
                    public_key: static_key.public_key().clone(),
                    signer: &signer,
                },
                binding: &binding,
            },
        )
        .await
        .expect("pinned host and remote signature authenticate");
        assert!(*authenticated.lock().unwrap());
        session.close().await;
    }

    #[tokio::test]
    async fn a_host_key_mismatch_hard_blocks_before_authentication() {
        let pins = HostKeyPins::parse(&[openssh(&host_key(1))]).unwrap();
        let static_key = host_key(3);
        let (stream, authenticated) =
            start_server(host_key(2), static_key.public_key().clone()).await;
        let signer = LocalSigner(static_key.clone());
        let binding = binding();
        let result = connect(
            stream,
            ConnectOptions {
                username: "blossom-ops",
                pins,
                auth: Authenticator::RemoteKey {
                    public_key: static_key.public_key().clone(),
                    signer: &signer,
                },
                binding: &binding,
            },
        )
        .await;
        assert!(matches!(result, Err(SshError::HostKeyMismatch)));
        assert!(!*authenticated.lock().unwrap());
    }
}
