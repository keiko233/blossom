//! Opt-in native systemd service lifecycle, durable deployment journal, and
//! signed release promotion.

mod boot;
mod control;
mod helper;
mod journal;
mod lifecycle;
mod native;
mod ports;
mod promote;
mod store;
mod systemd;

pub use helper::{ServiceControlArgs, run as run_control};
pub use journal::{Generation, RuntimeInstance};
pub use native::NativeRuntime;
pub use ports::{ActiveState, InvocationId, ServiceIdentity};
