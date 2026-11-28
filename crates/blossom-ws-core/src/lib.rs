//! Shared agent WebSocket transport primitives, v1 frozen wire codec, and v1
//! reconnect loop.

mod adapters;
mod codec;
mod ports;
mod reconnect;
#[cfg(target_os = "linux")]
mod telemetry_v1;

#[cfg(test)]
mod tests;

pub use adapters::{
    SensitiveHeader, TokioWsConnection, TokioWsTransport, WsTransportConfig, classify,
    web_socket_config, ws_url,
};
pub use codec::{
    AcmeDnsAckPayload, AcmeIssuePayload, AgentMessage, AgentWsFrame, CertificateDeployment,
    CodecError, ConfigAckPayload, ConfigNotifyPayload, DecodedFrame, HelloPayload,
    PROTOCOL_VERSION, PingPayload, ReservedFrame, UpdateStatePayload, UpdateStatusPayload,
    UpdateTarget, UpdateTriggerPayload, WelcomePayload, frame_type,
};
pub use ports::{
    AgentCommandSink, BACKOFF_SCHEDULE, Backoff, BearerSource, ChannelCommandSink,
    FALLBACK_AFTER_FAILURES, ReconnectOutcome, ReconnectPolicy, SessionToken, WsCommand,
    WsConnection, WsError, WsEvent, WsTransport, command_channel,
};
pub use reconnect::{HelloSource, Jitter, RandomJitter, enqueue_frame, run};
