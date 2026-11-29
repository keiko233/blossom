//! Control-plane-signed single-use target tickets.
//!
//! The bridge dials nothing without a ticket signed by the pinned control
//! plane key. A ticket is a compact JWS (`alg: "EdDSA"`, base64url without
//! padding) whose claims name an IP literal and port, audience
//! [`TICKET_AUDIENCE`], a short `exp`, and a `jti` accepted at most once. Page
//! script that is not handed a fresh ticket by the control plane therefore
//! cannot turn the bridge into a LAN pivot.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Deserialize;

/// The audience every local-bridge ticket must carry, so tickets minted for
/// other principals (such as a gateway) are never accepted here.
pub const TICKET_AUDIENCE: &str = "blossom-local-bridge";
/// Longest lifetime a ticket may claim, which also bounds replay-cache age.
pub(crate) const MAX_TICKET_TTL_SECONDS: u64 = 300;
const MAX_TICKET_BYTES: usize = 4096;
const REPLAY_CACHE_CAPACITY: usize = 4096;

/// A verified, not-yet-used target ticket.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TargetTicket {
    pub aud: String,
    pub exp: u64,
    pub jti: String,
    pub target_ip: IpAddr,
    pub target_port: u16,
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
    #[error("ticket audience is not the local bridge")]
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
            Self::ReplayCacheFull => "bridge_busy",
        }
    }
}

/// Verifies target tickets against the pinned control plane key.
#[derive(Debug)]
pub(crate) struct TicketVerifier {
    public_key: [u8; 32],
    seen: Mutex<HashMap<String, u64>>,
}

impl TicketVerifier {
    #[must_use]
    pub(crate) fn new(public_key: [u8; 32]) -> Self {
        Self {
            public_key,
            seen: Mutex::new(HashMap::new()),
        }
    }

    /// Verifies `token` at unix time `now` and consumes its `jti`. Every other
    /// check runs first, so a rejected ticket never occupies the cache.
    pub(crate) fn verify(&self, token: &str, now: u64) -> Result<TargetTicket, TicketError> {
        let payload = verify_jws(token, &self.public_key)?;
        let ticket: TargetTicket =
            serde_json::from_slice(&payload).map_err(|_| TicketError::InvalidClaims)?;
        if ticket.aud != TICKET_AUDIENCE {
            return Err(TicketError::WrongAudience);
        }
        if ticket.exp <= now {
            return Err(TicketError::Expired);
        }
        if ticket.exp - now > MAX_TICKET_TTL_SECONDS {
            return Err(TicketError::LifetimeTooLong);
        }
        if !(8..=128).contains(&ticket.jti.len()) || ticket.target_port == 0 {
            return Err(TicketError::InvalidClaims);
        }
        let mut seen = self
            .seen
            .lock()
            .expect("ticket replay cache lock is never poisoned");
        seen.retain(|_, expires| *expires > now);
        if seen.contains_key(&ticket.jti) {
            return Err(TicketError::Replayed);
        }
        if seen.len() >= REPLAY_CACHE_CAPACITY {
            return Err(TicketError::ReplayCacheFull);
        }
        seen.insert(ticket.jti.clone(), ticket.exp);
        Ok(ticket)
    }
}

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

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair as _};
    use serde_json::json;

    pub(crate) const NOW: u64 = 1_800_000_000;

    pub(crate) fn keypair() -> Ed25519KeyPair {
        Ed25519KeyPair::from_seed_unchecked(&[5u8; 32]).expect("test seed")
    }

    pub(crate) fn public_key(keypair: &Ed25519KeyPair) -> [u8; 32] {
        keypair.public_key().as_ref().try_into().unwrap()
    }

    pub(crate) fn sign(keypair: &Ed25519KeyPair, claims: &serde_json::Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
        let input = format!("{header}.{payload}");
        let signature = URL_SAFE_NO_PAD.encode(keypair.sign(input.as_bytes()).as_ref());
        format!("{input}.{signature}")
    }

    pub(crate) fn claims(jti: &str, exp: u64) -> serde_json::Value {
        json!({
            "aud": TICKET_AUDIENCE,
            "exp": exp,
            "jti": jti,
            "targetIp": "192.168.1.20",
            "targetPort": 22,
        })
    }

    #[test]
    fn a_signed_ticket_verifies_once() {
        let keypair = keypair();
        let verifier = TicketVerifier::new(public_key(&keypair));
        let token = sign(&keypair, &claims("jti_000001", NOW + 60));
        let ticket = verifier.verify(&token, NOW).unwrap();
        assert_eq!(ticket.target_ip, "192.168.1.20".parse::<IpAddr>().unwrap());
        assert_eq!(ticket.target_port, 22);
        assert_eq!(verifier.verify(&token, NOW + 1), Err(TicketError::Replayed));
    }

    #[test]
    fn unsigned_forged_expired_and_foreign_tickets_are_refused() {
        let keypair = keypair();
        let verifier = TicketVerifier::new(public_key(&keypair));

        let unsigned = format!(
            "{}.{}.",
            URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#),
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims("jti_000002", NOW + 60)).unwrap())
        );
        assert_eq!(
            verifier.verify(&unsigned, NOW),
            Err(TicketError::UnsupportedAlgorithm)
        );

        let attacker = Ed25519KeyPair::from_seed_unchecked(&[6u8; 32]).unwrap();
        let forged = sign(&attacker, &claims("jti_000003", NOW + 60));
        assert_eq!(
            verifier.verify(&forged, NOW),
            Err(TicketError::BadSignature)
        );

        let expired = sign(&keypair, &claims("jti_000004", NOW));
        assert_eq!(verifier.verify(&expired, NOW), Err(TicketError::Expired));

        let long = sign(
            &keypair,
            &claims("jti_000005", NOW + MAX_TICKET_TTL_SECONDS + 1),
        );
        assert_eq!(
            verifier.verify(&long, NOW),
            Err(TicketError::LifetimeTooLong)
        );

        let mut gateway = claims("jti_000006", NOW + 60);
        gateway["aud"] = json!("gw_test");
        let gateway = sign(&keypair, &gateway);
        assert_eq!(
            verifier.verify(&gateway, NOW),
            Err(TicketError::WrongAudience)
        );

        let mut hostname = claims("jti_000007", NOW + 60);
        hostname["targetIp"] = json!("nas.local");
        let hostname = sign(&keypair, &hostname);
        assert_eq!(
            verifier.verify(&hostname, NOW),
            Err(TicketError::InvalidClaims)
        );
    }
}
