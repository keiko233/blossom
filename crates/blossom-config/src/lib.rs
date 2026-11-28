//! Desired-state configuration fetch, generation-addressed certificate store,
//! managed-TLS materialization, and committed link-probe runtime.

mod certificate;
mod config;
pub mod managed;
mod probe_runtime;

pub use certificate::{
    CONTROL_PLANE_CERTIFICATE_ROOT, CertificateManager, CertificateRef, FULLCHAIN_FILE,
    GENERATION_DIR_PREFIX, LEGACY_CONTROL_PLANE_CERTIFICATE_ROOT, MANAGED_TLS_INLINE_FIELDS,
    MANAGED_TLS_MATERIAL_FIELDS, PRIVATE_KEY_FILE, StagedMaterial,
};
pub use config::{
    AgentPolicy, ApiEndpoint, CandidateConfig, ConfigError, ConfigManager, DeploymentRecord,
    FetchStatus,
};
pub use probe_runtime::{
    ProbeExecution, ProbeRuntime, applied_generation, closed_result, unavailable_result,
};
