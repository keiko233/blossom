//! Control-plane-signed single-use session tickets and the `Origin` allowlist.
//!
//! A ticket is a compact JWS (`header.payload.signature`, base64url without
//! padding) signed with the control plane's Ed25519 key (`alg: "EdDSA"`). It is
//! bound to this gateway (`aud`), expires quickly (`exp`), and is accepted at
//! most once (`jti`, remembered until it expires). The browser sends it in the
//! first WebSocket frame, never in the URL.

use std::collections::HashMap;
use std::sync::Mutex;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::{Deserialize, Serialize};

/// Longest accepted serialized ticket.
const MAX_TICKET_BYTES: usize = 16 * 1024;
/// Longest lifetime a ticket may claim, which also bounds replay-cache age.
pub(crate) const MAX_TICKET_TTL_SECONDS: u64 = 300;
/// Most unexpired `jti` values remembered at once; beyond it tickets fail closed.
const REPLAY_CACHE_CAPACITY: usize = 16_384;

/// The SSH channel a ticket authorizes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChannelKind {
    Pty,
    Exec,
    Sftp,
}

/// How the gateway authenticates to the target.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "strategy", rename_all = "snake_case")]
pub enum TargetAuth {
    /// A short-lived SSH CA user certificate for an ephemeral key.
    Ca,
    /// A control-plane-held static key; only signatures reach the gateway.
    StaticKey {
        #[serde(rename = "publicKey")]
        public_key: String,
    },
}

/// The SSH endpoint a ticket authorizes.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTarget {
    pub host: String,
    pub port: u16,
    pub username: String,
    /// OpenSSH-format host public keys (`ssh-ed25519 AAAA...`).
    pub pinned_host_keys: Vec<String>,
    pub auth: TargetAuth,
}

/// A verified, not-yet-used session ticket.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTicket {
    pub aud: String,
    pub exp: u64,
    pub jti: String,
    pub server_id: String,
    pub channel_kind: ChannelKind,
    pub admin_user_id: String,
    pub auth_session_id: String,
    pub target: SessionTarget,
    /// The exact command an `exec` ticket authorizes.
    #[serde(default)]
    pub command: Option<String>,
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    #[serde(default)]
    crit: Option<serde_json::Value>,
}

/// Why a ticket was refused. [`TicketError::code`] is safe to show a browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub(crate) enum TicketError {
    #[error("ticket is malformed")]
    Malformed,
    #[error("ticket algorithm is not EdDSA")]
    UnsupportedAlgorithm,
    #[error("ticket signature is invalid")]
    BadSignature,
    #[error("ticket audience does not match this gateway")]
    WrongAudience,
    #[error("ticket has expired")]
    Expired,
    #[error("ticket lifetime exceeds the maximum")]
    LifetimeTooLong,
    #[error("ticket claims are invalid")]
    InvalidClaims,
    #[error("ticket was already used")]
    Replayed,
    #[error("ticket replay cache is full")]
    ReplayCacheFull,
}

impl TicketError {
    #[must_use]
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Self::Malformed | Self::UnsupportedAlgorithm | Self::InvalidClaims => {
                "ticket_malformed"
            }
            Self::BadSignature => "ticket_signature_invalid",
            Self::WrongAudience => "ticket_audience_invalid",
            Self::Expired | Self::LifetimeTooLong => "ticket_expired",
            Self::Replayed => "ticket_replayed",
            Self::ReplayCacheFull => "gateway_busy",
        }
    }
}

/// Remembers used `jti` values until their tickets expire.
#[derive(Debug, Default)]
struct ReplayCache {
    seen: HashMap<String, u64>,
}

impl ReplayCache {
    fn insert(&mut self, jti: &str, exp: u64, now: u64) -> Result<(), TicketError> {
        self.seen.retain(|_, expires| *expires > now);
        if self.seen.contains_key(jti) {
            return Err(TicketError::Replayed);
        }
        if self.seen.len() >= REPLAY_CACHE_CAPACITY {
            return Err(TicketError::ReplayCacheFull);
        }
        self.seen.insert(jti.to_string(), exp);
        Ok(())
    }
}

/// Verifies session tickets for one gateway identity.
#[derive(Debug)]
pub(crate) struct TicketVerifier {
    public_key: [u8; 32],
    audience: String,
    replay: Mutex<ReplayCache>,
}

impl TicketVerifier {
    #[must_use]
    pub(crate) fn new(public_key: [u8; 32], audience: String) -> Self {
        Self {
            public_key,
            audience,
            replay: Mutex::new(ReplayCache::default()),
        }
    }

    /// Verifies `token` at unix time `now` and consumes its `jti`.
    ///
    /// The signature, audience, lifetime, and claims are all checked before
    /// the `jti` is recorded, so a rejected ticket never occupies the cache.
    pub(crate) fn verify(&self, token: &str, now: u64) -> Result<SessionTicket, TicketError> {
        let payload = verify_jws(token, &self.public_key)?;
        let ticket: SessionTicket =
            serde_json::from_slice(&payload).map_err(|_| TicketError::InvalidClaims)?;
        if ticket.aud != self.audience {
            return Err(TicketError::WrongAudience);
        }
        if ticket.exp <= now {
            return Err(TicketError::Expired);
        }
        if ticket.exp - now > MAX_TICKET_TTL_SECONDS {
            return Err(TicketError::LifetimeTooLong);
        }
        validate_claims(&ticket)?;
        self.replay
            .lock()
            .expect("ticket replay cache lock is never poisoned")
            .insert(&ticket.jti, ticket.exp, now)?;
        Ok(ticket)
    }
}

fn validate_claims(ticket: &SessionTicket) -> Result<(), TicketError> {
    let bounded = |value: &str, max: usize| !value.is_empty() && value.len() <= max;
    let valid = (8..=128).contains(&ticket.jti.len())
        && bounded(&ticket.server_id, 128)
        && bounded(&ticket.admin_user_id, 128)
        && bounded(&ticket.auth_session_id, 256)
        && bounded(&ticket.target.host, 253)
        && bounded(&ticket.target.username, 64)
        && ticket.target.port != 0
        && !ticket.target.pinned_host_keys.is_empty()
        // An exec ticket names its command; other channels must not carry one.
        && match ticket.channel_kind {
            ChannelKind::Exec => ticket
                .command
                .as_deref()
                .is_some_and(|command| bounded(command, 8 * 1024)),
            ChannelKind::Pty | ChannelKind::Sftp => ticket.command.is_none(),
        };
    if valid {
        Ok(())
    } else {
        Err(TicketError::InvalidClaims)
    }
}

/// Verifies a compact EdDSA JWS and returns its decoded payload.
fn verify_jws(token: &str, public_key: &[u8; 32]) -> Result<Vec<u8>, TicketError> {
    if token.len() > MAX_TICKET_BYTES {
        return Err(TicketError::Malformed);
    }
    let mut parts = token.split('.');
    let (Some(header), Some(payload), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(TicketError::Malformed);
    };
    let decode = |part: &str| {
        URL_SAFE_NO_PAD
            .decode(part)
            .map_err(|_| TicketError::Malformed)
    };
    let header: Header =
        serde_json::from_slice(&decode(header)?).map_err(|_| TicketError::Malformed)?;
    if header.alg != "EdDSA" || header.crit.is_some() {
        return Err(TicketError::UnsupportedAlgorithm);
    }
    let signing_input_len = token.len() - signature.len() - 1;
    UnparsedPublicKey::new(&ED25519, public_key)
        .verify(&token.as_bytes()[..signing_input_len], &decode(signature)?)
        .map_err(|_| TicketError::BadSignature)?;
    decode(payload)
}

/// Why a WebSocket upgrade's `Origin` was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(crate) enum OriginError {
    #[error("the Origin header is missing")]
    Missing,
    #[error("the Origin is not allowed")]
    NotAllowed,
    #[error("allowed origin `{0}` must be an exact `scheme://host[:port]` value")]
    InvalidConfig(String),
    #[error("at least one allowed origin is required")]
    Empty,
}

/// An exact-match `Origin` allowlist.
#[derive(Debug, Clone)]
pub(crate) struct OriginAllowlist {
    origins: Vec<String>,
}

impl OriginAllowlist {
    /// Accepts serialized origins exactly as browsers send them: lowercase
    /// `http`/`https` scheme and host, optional port, no path or slash.
    pub(crate) fn new<I>(origins: I) -> Result<Self, OriginError>
    where
        I: IntoIterator<Item = String>,
    {
        let origins: Vec<String> = origins
            .into_iter()
            .map(|origin| origin.trim().to_string())
            .filter(|origin| !origin.is_empty())
            .collect();
        if origins.is_empty() {
            return Err(OriginError::Empty);
        }
        for origin in &origins {
            if !is_serialized_origin(origin) {
                return Err(OriginError::InvalidConfig(origin.clone()));
            }
        }
        Ok(Self { origins })
    }

    pub(crate) fn check(&self, origin: Option<&str>) -> Result<(), OriginError> {
        let origin = origin.ok_or(OriginError::Missing)?;
        if self.origins.iter().any(|allowed| allowed == origin) {
            Ok(())
        } else {
            Err(OriginError::NotAllowed)
        }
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

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair as _};
    use serde_json::json;

    pub(crate) const NOW: u64 = 1_800_000_000;

    pub(crate) fn keypair() -> Ed25519KeyPair {
        Ed25519KeyPair::from_seed_unchecked(&[7u8; 32]).expect("test seed")
    }

    pub(crate) fn public_key(keypair: &Ed25519KeyPair) -> [u8; 32] {
        keypair
            .public_key()
            .as_ref()
            .try_into()
            .expect("ed25519 public key is 32 bytes")
    }

    pub(crate) fn sign(
        keypair: &Ed25519KeyPair,
        header: &serde_json::Value,
        claims: &serde_json::Value,
    ) -> String {
        let header = URL_SAFE_NO_PAD.encode(serde_json::to_vec(header).unwrap());
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
        let input = format!("{header}.{payload}");
        let signature = URL_SAFE_NO_PAD.encode(keypair.sign(input.as_bytes()).as_ref());
        format!("{input}.{signature}")
    }

    pub(crate) fn claims(jti: &str) -> serde_json::Value {
        json!({
            "aud": "gw_test",
            "exp": NOW + 60,
            "jti": jti,
            "serverId": "srv_1",
            "channelKind": "pty",
            "adminUserId": "usr_1",
            "authSessionId": "ses_1",
            "target": {
                "host": "203.0.113.7",
                "port": 22,
                "username": "blossom-ops",
                "pinnedHostKeys": ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOc2/k3Zcoe35yAuzWq5Tn151YAQABrtVXrA5EXlKBfn"],
                "auth": { "strategy": "ca" }
            }
        })
    }

    fn edsa() -> serde_json::Value {
        json!({ "alg": "EdDSA", "typ": "JWT" })
    }

    fn verifier(keypair: &Ed25519KeyPair) -> TicketVerifier {
        TicketVerifier::new(public_key(keypair), "gw_test".to_string())
    }

    #[test]
    fn a_valid_ticket_is_accepted_once() {
        let keypair = keypair();
        let verifier = verifier(&keypair);
        let token = sign(&keypair, &edsa(), &claims("jti_000001"));
        let ticket = verifier.verify(&token, NOW).expect("first use verifies");
        assert_eq!(ticket.channel_kind, ChannelKind::Pty);
        assert_eq!(ticket.target.auth, TargetAuth::Ca);
        assert_eq!(verifier.verify(&token, NOW), Err(TicketError::Replayed));
    }

    #[test]
    fn replayed_jti_is_forgotten_only_after_expiry() {
        let keypair = keypair();
        let verifier = verifier(&keypair);
        let first = sign(&keypair, &edsa(), &claims("jti_000002"));
        verifier.verify(&first, NOW).unwrap();
        let mut reissued = claims("jti_000002");
        reissued["exp"] = json!(NOW + 120);
        let second = sign(&keypair, &edsa(), &reissued);
        assert_eq!(
            verifier.verify(&second, NOW + 30),
            Err(TicketError::Replayed)
        );
        // Once the first ticket's expiry passes its jti is pruned.
        verifier
            .verify(&second, NOW + 61)
            .expect("pruned jti verifies");
    }

    #[test]
    fn signature_audience_lifetime_and_algorithm_are_enforced() {
        let keypair = keypair();
        let verifier = verifier(&keypair);
        let other = Ed25519KeyPair::from_seed_unchecked(&[9u8; 32]).unwrap();
        let forged = sign(&other, &edsa(), &claims("jti_000003"));
        assert_eq!(
            verifier.verify(&forged, NOW),
            Err(TicketError::BadSignature)
        );

        let mut wrong_aud = claims("jti_000004");
        wrong_aud["aud"] = json!("gw_other");
        let token = sign(&keypair, &edsa(), &wrong_aud);
        assert_eq!(
            verifier.verify(&token, NOW),
            Err(TicketError::WrongAudience)
        );

        let token = sign(&keypair, &edsa(), &claims("jti_000005"));
        assert_eq!(verifier.verify(&token, NOW + 60), Err(TicketError::Expired));

        let mut long = claims("jti_000006");
        long["exp"] = json!(NOW + MAX_TICKET_TTL_SECONDS + 1);
        let token = sign(&keypair, &edsa(), &long);
        assert_eq!(
            verifier.verify(&token, NOW),
            Err(TicketError::LifetimeTooLong)
        );

        let token = sign(&keypair, &json!({ "alg": "none" }), &claims("jti_000007"));
        assert_eq!(
            verifier.verify(&token, NOW),
            Err(TicketError::UnsupportedAlgorithm)
        );
        assert_eq!(verifier.verify("a.b", NOW), Err(TicketError::Malformed));

        // A rejected ticket must not consume its jti.
        let token = sign(&keypair, &edsa(), &claims("jti_000005"));
        verifier
            .verify(&token, NOW)
            .expect("jti was never consumed");
    }

    #[test]
    fn exec_tickets_must_bind_a_command() {
        let keypair = keypair();
        let verifier = verifier(&keypair);
        let mut exec = claims("jti_000008");
        exec["channelKind"] = json!("exec");
        let token = sign(&keypair, &edsa(), &exec);
        assert_eq!(
            verifier.verify(&token, NOW),
            Err(TicketError::InvalidClaims)
        );
        exec["command"] = json!("uptime");
        let token = sign(&keypair, &edsa(), &exec);
        let ticket = verifier.verify(&token, NOW).expect("bound exec verifies");
        assert_eq!(ticket.command.as_deref(), Some("uptime"));
    }

    #[test]
    fn origin_allowlist_is_exact() {
        let allowlist = OriginAllowlist::new(["https://admin.example.com".to_string()]).unwrap();
        assert!(allowlist.check(Some("https://admin.example.com")).is_ok());
        for origin in [
            "https://admin.example.com.evil.test",
            "http://admin.example.com",
            "https://admin.example.com:8443",
            "https://ADMIN.example.com",
            "null",
        ] {
            assert_eq!(
                allowlist.check(Some(origin)),
                Err(OriginError::NotAllowed),
                "{origin}"
            );
        }
        assert_eq!(allowlist.check(None), Err(OriginError::Missing));
    }

    #[test]
    fn origin_config_must_be_serialized_origins() {
        for bad in [
            "https://admin.example.com/",
            "https://admin.example.com/path",
            "admin.example.com",
            "ftp://admin.example.com",
            "https://Admin.example.com",
            "https://user@admin.example.com",
        ] {
            assert!(
                matches!(
                    OriginAllowlist::new([bad.to_string()]),
                    Err(OriginError::InvalidConfig(_))
                ),
                "{bad}"
            );
        }
        assert!(matches!(
            OriginAllowlist::new(Vec::<String>::new()),
            Err(OriginError::Empty)
        ));
    }
}
