//! The tunnel actor: admits requests, enforces the concurrency cap, and owns
//! every tunnel task so shutdown can stop and await them all.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::task::{Id, JoinHandle, JoinSet};
use tokio::time;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use blossom_ws_core::BearerSource;

use crate::config::TunnelConfig;
use crate::tunnel::{self, TunnelRequest};
use crate::wire::TunnelErrorCode;

/// Requests waiting for the actor. A full queue refuses new requests rather
/// than growing.
const REQUEST_QUEUE: usize = 16;
/// Concurrent `capacity_exceeded` reports. Beyond this a request over the cap
/// is dropped and the control plane times it out.
const MAX_PENDING_REJECTIONS: usize = 4;
/// Upper bound on waiting for tunnels to close at shutdown.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

enum Control {
    Open(TunnelRequest),
    CloseAll,
}

/// Why a request was not queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SubmitError {
    #[error("tunnel request queue is full")]
    QueueFull,
    #[error("tunnel manager stopped")]
    Stopped,
}

/// The agent core's handle to the tunnel actor.
pub struct TunnelManager {
    control: mpsc::Sender<Control>,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl TunnelManager {
    /// Starts the actor. Tunnels authenticate the data plane with `auth`, the
    /// same bearer the control session presents.
    #[must_use]
    pub fn spawn(config: TunnelConfig, auth: Arc<dyn BearerSource>) -> Self {
        let (control, receiver) = mpsc::channel(REQUEST_QUEUE);
        let cancel = CancellationToken::new();
        let actor = Actor {
            config: Arc::new(config),
            auth,
            cancel: cancel.clone(),
            generation: cancel.child_token(),
            tunnels: JoinSet::new(),
            ids: HashMap::new(),
            active: HashSet::new(),
            rejections: JoinSet::new(),
        };
        let task = tokio::spawn(actor.run(receiver));
        Self {
            control,
            cancel,
            task,
        }
    }

    /// Queues a request without waiting.
    pub fn submit(&self, request: TunnelRequest) -> Result<(), SubmitError> {
        self.control
            .try_send(Control::Open(request))
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => SubmitError::QueueFull,
                mpsc::error::TrySendError::Closed(_) => SubmitError::Stopped,
            })
    }

    /// Closes every open tunnel (for example after an administrative
    /// disable). New requests are still admitted.
    pub fn close_all(&self) {
        let _ = self.control.try_send(Control::CloseAll);
    }

    /// Stops every tunnel with `agent_shutdown` and waits for them to close.
    pub async fn shutdown(self) {
        self.cancel.cancel();
        let _ = self.task.await;
    }
}

struct Actor {
    config: Arc<TunnelConfig>,
    auth: Arc<dyn BearerSource>,
    cancel: CancellationToken,
    /// Cancelled by `close_all` and replaced, so later tunnels are unaffected.
    generation: CancellationToken,
    tunnels: JoinSet<()>,
    ids: HashMap<Id, String>,
    active: HashSet<String>,
    rejections: JoinSet<()>,
}

impl Actor {
    async fn run(mut self, mut control: mpsc::Receiver<Control>) {
        loop {
            tokio::select! {
                _ = self.cancel.cancelled() => break,
                message = control.recv() => match message {
                    Some(Control::Open(request)) => self.admit(request),
                    Some(Control::CloseAll) => {
                        self.generation.cancel();
                        self.generation = self.cancel.child_token();
                    }
                    None => break,
                },
                Some(done) = self.tunnels.join_next_with_id(), if !self.tunnels.is_empty() => {
                    let id = match done {
                        Ok((id, ())) => id,
                        Err(error) => {
                            warn!("jump tunnel task failed: {error}");
                            error.id()
                        }
                    };
                    if let Some(tunnel_id) = self.ids.remove(&id) {
                        self.active.remove(&tunnel_id);
                    }
                }
                Some(_) = self.rejections.join_next(), if !self.rejections.is_empty() => {}
            }
        }
        self.cancel.cancel();
        let drain = async {
            while self.tunnels.join_next().await.is_some() {}
            while self.rejections.join_next().await.is_some() {}
        };
        if time::timeout(SHUTDOWN_TIMEOUT, drain).await.is_err() {
            self.tunnels.abort_all();
            self.rejections.abort_all();
        }
    }

    fn admit(&mut self, request: TunnelRequest) {
        if self.active.contains(&request.tunnel_id) {
            debug!(tunnel_id = %request.tunnel_id, "ignoring a duplicate tunnel request");
            return;
        }
        let config = self.config.clone();
        let auth = self.auth.clone();
        let cancel = self.generation.clone();
        if self.active.len() >= self.config.max_tunnels {
            if self.rejections.len() >= MAX_PENDING_REJECTIONS {
                warn!(tunnel_id = %request.tunnel_id, "tunnel request dropped: at capacity");
                return;
            }
            warn!(tunnel_id = %request.tunnel_id, "tunnel request refused: at capacity");
            self.rejections.spawn(async move {
                tunnel::reject(
                    &config,
                    auth.as_ref(),
                    request,
                    TunnelErrorCode::CapacityExceeded,
                    cancel,
                )
                .await;
            });
            return;
        }
        let tunnel_id = request.tunnel_id.clone();
        let handle = self.tunnels.spawn(async move {
            tunnel::run(&config, auth.as_ref(), request, cancel).await;
        });
        self.ids.insert(handle.id(), tunnel_id.clone());
        self.active.insert(tunnel_id);
    }
}
