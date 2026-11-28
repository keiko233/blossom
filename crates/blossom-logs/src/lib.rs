//! Retained redacted log buffer and local log-level policy.

mod layer;
mod model;
mod policy;
mod ring;
mod search;
mod store;
mod text;

#[cfg(test)]
mod tests;

pub use layer::{CaptureLayer, SING_BOX_OUTPUT_TARGET};
pub use model::{
    CONTEXT_MAX_LINES, DEFAULT_MAX_AGE_HOURS, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, GapReason,
    LogCursor, LogGap, LogLevel, LogRecord, LogSource, MAX_TEXT_BYTES, RESUME_MAX_RECORDS,
    RingLimits, SEARCH_MAX_CONCURRENT, SEARCH_PAGE_MAX, SEARCH_QUERY_MAX_CHARS, SearchCursor,
};
pub use policy::{
    AgentFilter, DEFAULT_TEMPORARY, DecisionReason, Level, LogOverlay, LogPolicy, MAX_TEMPORARY,
    PolicyAction, PolicyDecision, PolicyError, PolicyRequest, PolicyStatus, RETRY_INTERVAL,
    RecordingFilter, SOURCES, Source,
};
pub use ring::{ContextError, LogContext, LogResume};
pub use search::{Coverage, LogQuery, QueryError, SearchError, SearchPage, SearchRequest};
pub use store::{LogStore, StoreError};
pub use text::{PrivateKeyBlock, REDACTED, SecretRegistryFull, SecretScope, strip_ansi};
