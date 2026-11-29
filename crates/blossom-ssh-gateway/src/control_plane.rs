//! HTTP adapter for the gateway's control-plane principal.
//!
//! The gateway authenticates with its own bearer credential (never an agent
//! token) and calls three endpoints relative to the configured `/api` base:
//!
//! - `POST gateway/v1/authority` — revalidates a live session.
//! - `POST gateway/v1/certificate` — issues a short-lived CA user certificate
//!   for an ephemeral public key.
//! - `POST gateway/v1/sign` — signs a static-key `userauth` payload and
//!   returns only the signature.
//!
//! Every request names the session ticket (`jti`, `serverId`,
//! `authSessionId`) so the control plane signs only for active sessions.

use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use reqwest::{StatusCode, Url};
use russh::keys::{Certificate, HashAlg, PublicKey};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::config::GatewayToken;
use crate::server::{AuthorityChecker, AuthorityError};
use crate::ssh_client::{
    CertificateIssuer, RemoteSigner, SessionBinding, SignRequest, SignerError,
};
use crate::ticket::{ChannelKind, SessionTicket};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// The gateway's control-plane client.
pub(crate) struct ControlPlaneClient {
    http: reqwest::Client,
    base: Url,
    gateway_id: String,
    token: GatewayToken,
}

#[derive(Debug)]
enum CallError {
    Rejected,
    Unavailable,
    InvalidResponse,
}

impl From<CallError> for SignerError {
    fn from(error: CallError) -> Self {
        match error {
            CallError::Rejected => Self::Rejected,
            CallError::Unavailable => Self::Unavailable,
            CallError::InvalidResponse => Self::InvalidResponse,
        }
    }
}

impl ControlPlaneClient {
    pub(crate) fn new(base: Url, gateway_id: String, token: GatewayToken) -> reqwest::Result<Self> {
        let http = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            http,
            base,
            gateway_id,
            token,
        })
    }

    async fn post<B, R>(&self, path: &str, body: &B) -> Result<R, CallError>
    where
        B: Serialize + Sync,
        R: DeserializeOwned,
    {
        let url = self.base.join(path).map_err(|_| CallError::Unavailable)?;
        let response = self
            .http
            .post(url)
            .bearer_auth(self.token.expose())
            .json(body)
            .send()
            .await
            .map_err(|_| CallError::Unavailable)?;
        match response.status() {
            status if status.is_success() => response
                .json()
                .await
                .map_err(|_| CallError::InvalidResponse),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::CONFLICT => {
                Err(CallError::Rejected)
            }
            _ => Err(CallError::Unavailable),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionRef<'a> {
    gateway_id: &'a str,
    jti: &'a str,
    server_id: &'a str,
    auth_session_id: &'a str,
}

impl<'a> SessionRef<'a> {
    fn new(gateway_id: &'a str, binding: &'a SessionBinding) -> Self {
        Self {
            gateway_id,
            jti: &binding.jti,
            server_id: &binding.server_id,
            auth_session_id: &binding.auth_session_id,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthorityRequest<'a> {
    #[serde(flatten)]
    session: SessionRef<'a>,
    admin_user_id: &'a str,
    channel_kind: ChannelKind,
}

#[derive(Deserialize)]
struct AuthorityResponse {
    authorized: bool,
}

#[async_trait]
impl AuthorityChecker for ControlPlaneClient {
    async fn check(&self, ticket: &SessionTicket) -> Result<(), AuthorityError> {
        let binding = SessionBinding::from(ticket);
        let request = AuthorityRequest {
            session: SessionRef::new(&self.gateway_id, &binding),
            admin_user_id: &ticket.admin_user_id,
            channel_kind: ticket.channel_kind,
        };
        match self
            .post::<_, AuthorityResponse>("gateway/v1/authority", &request)
            .await
        {
            Ok(AuthorityResponse { authorized: true }) => Ok(()),
            Ok(AuthorityResponse { authorized: false }) | Err(CallError::Rejected) => {
                Err(AuthorityError::Revoked)
            }
            Err(CallError::Unavailable | CallError::InvalidResponse) => {
                Err(AuthorityError::Unavailable)
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CertificateRequest<'a> {
    #[serde(flatten)]
    session: SessionRef<'a>,
    public_key: String,
}

#[derive(Deserialize)]
struct CertificateResponse {
    certificate: String,
}

#[async_trait]
impl CertificateIssuer for ControlPlaneClient {
    async fn issue(
        &self,
        binding: &SessionBinding,
        public_key: &PublicKey,
    ) -> Result<Certificate, SignerError> {
        let request = CertificateRequest {
            session: SessionRef::new(&self.gateway_id, binding),
            public_key: public_key
                .to_openssh()
                .map_err(|_| SignerError::InvalidResponse)?,
        };
        let response: CertificateResponse = self.post("gateway/v1/certificate", &request).await?;
        Certificate::from_openssh(response.certificate.trim())
            .map_err(|_| SignerError::InvalidResponse)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignBody<'a> {
    #[serde(flatten)]
    session: SessionRef<'a>,
    public_key: String,
    hash_alg: Option<&'static str>,
    payload: String,
}

#[derive(Deserialize)]
struct SignResponse {
    signature: String,
}

#[async_trait]
impl RemoteSigner for ControlPlaneClient {
    async fn sign(&self, request: SignRequest<'_>) -> Result<Vec<u8>, SignerError> {
        let hash_alg = match request.hash_alg {
            None => None,
            Some(HashAlg::Sha256) => Some("sha256"),
            Some(HashAlg::Sha512) => Some("sha512"),
            Some(_) => return Err(SignerError::Rejected),
        };
        let body = SignBody {
            session: SessionRef::new(&self.gateway_id, request.binding),
            public_key: request
                .public_key
                .to_openssh()
                .map_err(|_| SignerError::InvalidResponse)?,
            hash_alg,
            payload: STANDARD.encode(request.payload),
        };
        let response: SignResponse = self.post("gateway/v1/sign", &body).await?;
        STANDARD
            .decode(response.signature.trim())
            .map_err(|_| SignerError::InvalidResponse)
    }
}

impl From<&SessionTicket> for SessionBinding {
    fn from(ticket: &SessionTicket) -> Self {
        Self {
            jti: ticket.jti.clone(),
            server_id: ticket.server_id.clone(),
            auth_session_id: ticket.auth_session_id.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_bodies_use_the_camel_case_wire_names() {
        let binding = SessionBinding {
            jti: "jti_000001".to_string(),
            server_id: "srv_1".to_string(),
            auth_session_id: "ses_1".to_string(),
        };
        let body = AuthorityRequest {
            session: SessionRef::new("gw_test", &binding),
            admin_user_id: "usr_1",
            channel_kind: ChannelKind::Pty,
        };
        assert_eq!(
            serde_json::to_value(&body).unwrap(),
            serde_json::json!({
                "gatewayId": "gw_test",
                "jti": "jti_000001",
                "serverId": "srv_1",
                "authSessionId": "ses_1",
                "adminUserId": "usr_1",
                "channelKind": "pty",
            })
        );
    }
}
