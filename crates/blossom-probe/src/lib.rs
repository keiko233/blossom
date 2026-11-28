//! Managed link-probe contract, local isolation validation, responder, and
//! executor.

#[expect(
    dead_code,
    reason = "keeps compatibility helpers used by unit tests and the managed snapshot path"
)]
mod contract;
mod executor;
#[expect(dead_code, reason = "loopback HTTP transport helpers")]
mod http;
mod identity;
#[expect(dead_code, reason = "candidate isolation helpers used in tests")]
mod isolation;
#[expect(dead_code, reason = "probe manifest constants used in tests")]
mod manifest;
mod responder;

pub use contract::{
    LinkProbeEndpoint, LinkProbeOutcome, LinkProbeRequest, LinkProbeResult,
    MANAGED_LINK_PROBE_CAPABILITY, ManagedApplied, ManagedGeneration,
};
pub use executor::{HttpConnectProbeTransport, ProbeExecutionContext, ProbeExecutor};
pub use identity::{LinkCredential, PeerLinkIdentity};
pub use isolation::{ProbeCandidateBindings, validate_probe_bindings};
pub use manifest::{
    ManagedProbeBinding, PROBE_RESPONDER_ENDPOINT, ProbeBindingError, ProbeDestinationBinding,
    install_probe_config, resolve_bindings, validate_manifest,
};
pub use responder::{ProbeError, ProbeResponder, ProbeResponderBinding};
