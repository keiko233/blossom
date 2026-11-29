//! The explicit legacy runtime: v1 WebSocket plus HTTP config poll,
//! heartbeat, and traffic, and the supervision helpers both transports share.
//!
//! Protocol v2 never reaches this module's loop. The apply path, update
//! reconciler, PTY plumbing, ACME wiring, and status types here are shared
//! with `agent_v2` and keep every safety invariant: preflight, promotion,
//! process replacement, probation, and rollback.

use std::num::NonZeroU64;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use chrono::Utc;
use tokio::signal;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, error, info, warn};

use crate::cli::{Args, ServiceStartup, agent_capabilities};
use crate::{AGENT_BUILD_ID, AGENT_VERSION};
use blossom_acme::AcmeManager;
use blossom_acme::DEFAULT_CHALLENGE_TIMEOUT;
use blossom_acme::DnsAck;
use blossom_acme::InstantAcmeBackend;
use blossom_api_client as client;
use blossom_config as config;
use blossom_config::{AgentPolicy, CandidateConfig, ConfigError, ConfigManager, FetchStatus};
use blossom_logs::{
    DecisionReason, LogOverlay, LogPolicy, PolicyAction, PolicyStatus, Source as PolicySource,
};
use blossom_logs::{LogStore, SecretScope};
use blossom_metering::TrafficReporter;
use blossom_metering::{NativeMetering, StatsEndpoint};
use blossom_process::{
    AGENT_RESTART_EXIT_CODE, UpdateConfig, UpdateManager, UpdateStatus, supports_singbox_version,
};
use blossom_process::{
    ProcessState, SingBoxManager, check_config, resolve_binary, singbox_version,
};
use blossom_pty as pty;
use blossom_service::NativeRuntime;
use blossom_ws_core as ws;
use blossom_ws_core::{AgentCommandSink, ChannelCommandSink, WsCommand, WsEvent};
use blossom_ws_core::{
    AgentMessage, AgentWsFrame, CertificateDeployment, ConfigAckPayload, HelloPayload,
    UpdateStatePayload, UpdateStatusPayload, UpdateTarget, UpdateTriggerPayload, WelcomePayload,
    frame_type,
};
use blossom_ws_core::{SensitiveHeader, TokioWsTransport, WsTransportConfig, ws_url};
use blossom_ws_v2::codec::truncate_utf8_bytes;

const RUNTIME_PROBATION: Duration = Duration::from_secs(11);

pub(crate) fn new_update_manager(
    args: &Args,
    sing_box_version: Option<String>,
) -> Result<UpdateManager> {
    let state_dir = args.state_dir.clone();
    UpdateManager::new(
        UpdateConfig {
            state_dir: state_dir.clone(),
            download_dir: args
                .download_dir
                .clone()
                .unwrap_or_else(|| state_dir.join("downloads")),
            github_api: args.github_api.clone(),
            agent_repo: args.release_repo.clone(),
            singbox_repo: args.sing_box_release_repo.clone(),
            github_token: args.github_token.clone(),
            self_update: args.self_update,
            retry_after: Duration::from_secs(args.update_retry_seconds),
        },
        AGENT_VERSION.to_string(),
        sing_box_version,
    )
}

pub(crate) fn new_pty_manager(
    args: &Args,
    events: mpsc::Sender<pty::PtyEvent>,
) -> (pty::PtyManager, bool) {
    // A root agent would hand the browser a root shell, so PTY stays off there
    // even when opted in. The installer runs the agent as a dedicated account.
    let identity = pty::PtyIdentity::current();
    let enabled = args.pty_enabled && !identity.is_root();
    if args.pty_enabled && !enabled {
        error!(
            "agent PTY terminal disabled: the agent runs as root; run it under its dedicated non-root service account"
        );
    }
    let launch = pty::LaunchConfig {
        shell: args.pty_shell.clone(),
        working_dir: args.pty_working_dir.clone(),
    };
    let manager = pty::PtyManager::new(
        pty::PtyLimits::new(
            enabled,
            args.pty_max_sessions as usize,
            Duration::from_secs(args.pty_idle_timeout_seconds),
            Duration::from_secs(args.pty_max_session_seconds),
        ),
        identity.user.clone(),
        Box::new(pty::PortablePtyFactory::new(
            events,
            launch.clone(),
            identity.user.clone(),
        )),
    );
    if enabled {
        info!(
            max_sessions = manager.limits().max_sessions(),
            idle_timeout_seconds = manager.limits().idle_timeout().as_secs(),
            max_session_seconds = manager.limits().max_session().as_secs(),
            working_dir = %args.pty_working_dir.display(),
            user = %identity.user,
            "agent PTY terminal enabled"
        );
        match pty::resolve_shell(launch.shell.as_deref(), pty::is_runnable_file) {
            Ok(shell) => info!(shell = %shell.display(), "PTY shell resolved"),
            Err(error) => warn!("PTY sessions will fail until this is fixed: {error}"),
        }
    } else {
        info!("agent PTY terminal disabled; set AGENT_PTY_ENABLED=true to opt in");
    }
    (manager, enabled)
}

pub(crate) fn new_acme_manager(args: &Args, sink: Arc<dyn AgentCommandSink>) -> Arc<AcmeManager> {
    Arc::new(AcmeManager::new(
        Arc::new(InstantAcmeBackend::new()),
        args.acme_http_bind,
        sink,
        DEFAULT_CHALLENGE_TIMEOUT + Duration::from_secs(30),
        Duration::from_secs(args.acme_dns_settle_seconds),
    ))
}

/// Runs the explicit legacy protocol until shutdown or a self-update restart.
pub(crate) async fn run(
    args: Args,
    startup: ServiceStartup,
    logs: LogStore,
    log_policy: Arc<LogPolicy>,
) -> Result<()> {
    let token = startup
        .auth
        .static_token()
        .expect("legacy protocol requires a static token");
    let client = client::new_client(&startup.url, token)?;

    let bin = resolve_binary(args.sing_box_path.clone());
    let mut sing_box_version = singbox_version(&bin).await;
    if let Some(version) = sing_box_version.as_deref()
        && !supports_singbox_version(version)
    {
        warn!(
            "sing-box {version} is too old for connection-stream traffic; set a desired sing-box version >= 1.14"
        );
    }
    let state_dir = args.state_dir.clone();
    let traffic_dir = state_dir.join("traffic");
    let mut config = ConfigManager::new(
        client.clone(),
        state_dir.clone(),
        logs.clone(),
        log_policy.clone(),
    )?;
    logs.replace_secrets(SecretScope::StatsApi, config.api_endpoint().secret.iter())?;
    let mut updates = new_update_manager(&args, sing_box_version.clone())?;
    let (mut manager, startup_error) = start_last_known_good(&mut config, &bin).await;
    let api_endpoint = config.api_endpoint().clone();
    let mut reporter = match TrafficReporter::new(
        api_endpoint.addr.clone(),
        api_endpoint.secret.clone(),
        traffic_dir.clone(),
    ) {
        Ok(reporter) => Some(reporter),
        Err(error) => {
            error!("failed to start traffic reporter: {error}");
            None
        }
    };
    let mut status = AgentStatus::from_config(&config);
    if let Some(message) = startup_error {
        status.error = Some(ReportedError {
            phase: "startup",
            code: "SINGBOX_START_FAILED",
            message,
            node_id: None,
            occurred_at: Utc::now(),
        });
    }
    let mut policy = AgentPolicy {
        config_poll_interval_seconds: args.interval,
        heartbeat_interval_seconds: args.interval.min(300),
        desired_agent_version: None,
        desired_sing_box_version: None,
    };
    // The push channel is optional: it is never required for correctness, and
    // every failure path leaves the HTTP poll/heartbeat loop untouched.
    let (command_sink, command_receiver) = ws::command_channel(64);
    let command_sink = Arc::new(command_sink);
    let (pty_event_sender, mut pty_events) = mpsc::channel::<pty::PtyEvent>(64);
    let (mut pty_manager, pty_enabled) = new_pty_manager(&args, pty_event_sender);
    let capabilities = agent_capabilities(pty_enabled);
    let hello_snapshot = Arc::new(Mutex::new(HelloSnapshot::capture(
        &config,
        &updates,
        &capabilities,
    )));
    if args.ws_enabled {
        let sink = command_sink.clone();
        updates.set_status_observer(Arc::new(move |agent, singbox| {
            if let Ok(frame) = AgentWsFrame::new(
                frame_type::UPDATE_STATUS,
                update_status_payload_from(agent, singbox),
            ) {
                ws::enqueue_frame(sink.as_ref(), frame);
            }
        }));
    }
    let mut ws_link = if args.ws_enabled {
        start_ws(
            &startup.url,
            token,
            hello_snapshot.clone(),
            command_receiver,
            command_sink.clone(),
        )
    } else {
        info!("agent websocket disabled; using HTTP config poll and heartbeat");
        WsLink::disabled()
    };
    let acme = new_acme_manager(&args, command_sink.clone());

    match sync_config(&mut config, &mut manager, &bin, &mut status).await {
        Ok(next) => policy = next,
        Err(e) => error!("initial config sync failed: {e}"),
    }
    hello_snapshot
        .lock()
        .expect("hello snapshot lock")
        .refresh(&config, &updates);
    if reconcile_updates(
        &mut updates,
        &policy,
        &mut manager,
        &bin,
        &mut config,
        &mut sing_box_version,
    )
    .await
    {
        heartbeat(
            &client,
            &mut config,
            manager.as_ref(),
            &status,
            policy.clone(),
            sing_box_version.as_deref(),
            &updates,
            &capabilities,
        )
        .await;
        if let Some(manager) = manager.take() {
            manager.shutdown().await;
        }
        info!("agent update installed; exiting for supervisor restart");
        std::process::exit(AGENT_RESTART_EXIT_CODE);
    }
    reconcile_reporter(config.api_endpoint(), &mut reporter, &traffic_dir);
    heartbeat(
        &client,
        &mut config,
        manager.as_ref(),
        &status,
        policy.clone(),
        sing_box_version.as_deref(),
        &updates,
        &capabilities,
    )
    .await;

    info!(
        "agent running; config poll={}s heartbeat={}s",
        policy.config_poll_interval_seconds, policy.heartbeat_interval_seconds
    );
    let mut ws_events = ws_link.take_events();
    let mut ws_transport = "http-fallback";
    let mut config_sleep = Box::pin(tokio::time::sleep(Duration::from_secs(
        policy.config_poll_interval_seconds,
    )));
    let mut heartbeat_sleep = Box::pin(tokio::time::sleep(Duration::from_secs(
        policy.heartbeat_interval_seconds,
    )));
    let mut pty_tick = tokio::time::interval(Duration::from_secs(15));
    pty_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    pty_tick.tick().await;
    let mut log_policy_tick = tokio::time::interval(Duration::from_secs(5));
    log_policy_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    log_policy_tick.tick().await;

    loop {
        let ws_event = async {
            match ws_events.as_mut() {
                Some(events) => events.recv().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = log_policy_tick.tick() => {
                log_policy_maintenance(
                    &log_policy,
                    &mut config,
                    &mut manager,
                    &bin,
                    RUNTIME_PROBATION,
                )
                .await;
            }
            _ = pty_tick.tick() => {
                for exit in pty_manager.reap_expired(Instant::now()) {
                    send_pty_exit(command_sink.as_ref(), exit);
                }
            }
            event = pty_events.recv() => {
                if let Some(event) = event {
                    handle_pty_event(event, &mut pty_manager, command_sink.as_ref());
                }
            }
            _ = &mut config_sleep => {
                if let Some(reporter) = reporter.as_mut() {
                    reporter.collect_and_report(&client).await;
                }
                let exit = config_cycle(
                    &mut config,
                    &mut manager,
                    &bin,
                    &mut status,
                    &mut policy,
                    &mut updates,
                    &mut sing_box_version,
                )
                .await;
                if exit {
                    exit_for_restart(
                        manager.take(),
                        &client,
                        &mut config,
                        &status,
                        &policy,
                        sing_box_version.as_deref(),
                        &updates,
                        &capabilities,
                    )
                    .await;
                }
                reconcile_reporter(config.api_endpoint(), &mut reporter, &traffic_dir);
                refresh_hello(&hello_snapshot, &config, &updates);
                heartbeat(
                    &client,
                    &mut config,
                    manager.as_ref(),
                    &status,
                    policy.clone(),
                    sing_box_version.as_deref(),
                    &updates,
                    &capabilities,
                ).await;
                config_sleep.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(policy.config_poll_interval_seconds));
                heartbeat_sleep.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(policy.heartbeat_interval_seconds));
            }
            _ = &mut heartbeat_sleep => {
                heartbeat(
                    &client,
                    &mut config,
                    manager.as_ref(),
                    &status,
                    policy.clone(),
                    sing_box_version.as_deref(),
                    &updates,
                    &capabilities,
                ).await;
                heartbeat_sleep.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(policy.heartbeat_interval_seconds));
            }
            event = ws_event => {
                let Some(event) = event else {
                    ws_events = None;
                    continue;
                };
                match event {
                    WsEvent::Connected { welcome } => {
                        ws_transport = "ws";
                        info!(
                            server = %welcome.server_name,
                            revision_seq = welcome.desired_revision_seq,
                            "agent websocket connected; HTTP polling remains as fallback"
                        );
                        apply_ws_policy(&welcome, &mut policy);
                        config_sleep.as_mut().reset(
                            tokio::time::Instant::now()
                                + Duration::from_secs(policy.config_poll_interval_seconds),
                        );
                        heartbeat_sleep.as_mut().reset(
                            tokio::time::Instant::now()
                                + Duration::from_secs(policy.heartbeat_interval_seconds),
                        );
                        refresh_hello(&hello_snapshot, &config, &updates);
                    }
                    WsEvent::Recovered => {
                        ws_transport = "ws";
                        info!("agent websocket push channel recovered");
                    }
                    WsEvent::Fallback { reason } => {
                        ws_transport = "http-fallback";
                        for exit in pty_manager.close_all(pty::PtyExitReason::AgentDisconnected) {
                            send_pty_exit(command_sink.as_ref(), exit);
                        }
                        warn!(
                            "agent websocket unavailable ({reason}); using HTTP config poll and heartbeat"
                        );
                    }
                    WsEvent::Disconnected { reason } => {
                        ws_transport = "http-fallback";
                        for exit in pty_manager.close_all(pty::PtyExitReason::AgentDisconnected) {
                            send_pty_exit(command_sink.as_ref(), exit);
                        }
                        info!("agent websocket disconnected: {reason}");
                    }
                    WsEvent::Frame(message) => {
                        handle_ws_frame(
                            message,
                            &client,
                            &mut config,
                            &mut manager,
                            &bin,
                            &mut status,
                            &mut policy,
                            &mut updates,
                            &mut sing_box_version,
                            command_sink.as_ref(),
                            &acme,
                            &capabilities,
                            &mut pty_manager,
                        )
                        .await;
                        reconcile_reporter(config.api_endpoint(), &mut reporter, &traffic_dir);
                        refresh_hello(&hello_snapshot, &config, &updates);
                    }
                }
            }
            _ = shutdown_signal() => {
                info!("received shutdown signal");
                break;
            }
        }
    }

    if let Some(manager) = manager {
        manager.shutdown().await;
    }
    acme.shutdown().await;
    ws_link.shutdown().await;
    info!("agent stopped; last transport={ws_transport}");
    Ok(())
}
#[derive(Debug, Clone)]
pub(crate) struct ReportedError {
    pub(crate) phase: &'static str,
    pub(crate) code: &'static str,
    pub(crate) message: String,
    pub(crate) node_id: Option<String>,
    pub(crate) occurred_at: chrono::DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub(crate) struct AgentStatus {
    pub(crate) config_state: &'static str,
    pub(crate) observed_revision: Option<String>,
    pub(crate) error: Option<ReportedError>,
}

impl AgentStatus {
    pub(crate) fn from_config(config: &ConfigManager) -> Self {
        Self {
            config_state: if config.applied_revision().is_some() {
                "applied"
            } else {
                "unknown"
            },
            observed_revision: config.observed_revision().map(str::to_owned),
            error: None,
        }
    }
}

/// Runs the local half of the log-level policy: expires temporary overrides,
/// retries failed applications with a bound, and applies agent filter changes.
/// The v1 supervision loop and the v2 core both call it from their single
/// select loop, so it is serialized with configuration reconciliation.
pub(crate) async fn log_policy_maintenance(
    policy: &Arc<LogPolicy>,
    config: &mut ConfigManager,
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    probation: Duration,
) {
    let now = Utc::now();
    let mut decisions = policy.expire(now);
    decisions.extend(policy.retry_due(now));
    if decisions.is_empty() {
        return;
    }
    // Apply one source at a time. A sing-box reload awaits probation, and the
    // policy timestamps must reflect the world when that reload finishes.
    for decision in decisions {
        let Some(action) = decision.action.as_ref() else {
            continue;
        };
        match action {
            PolicyAction::Agent(level) => {
                if let Some(status) = policy.apply_agent(*level, Utc::now()) {
                    report_policy_status(&status, decision.reason);
                }
            }
            PolicyAction::SingBox(overlay) => {
                if !config.has_active_config() {
                    // There is nothing to overlay yet. Keep the request pending
                    // until a validated configuration exists.
                    continue;
                }
                let result =
                    apply_singbox_log_overlay(config, manager, bin, *overlay, probation).await;
                match policy.record(PolicySource::SingBox, overlay.effective, result, Utc::now()) {
                    Some(status) => report_policy_status(&status, decision.reason),
                    None => warn!("log policy changed while the sing-box overlay applied"),
                }
            }
        }
    }
}

fn report_policy_status(status: &PolicyStatus, reason: DecisionReason) {
    match &status.error {
        Some(error) => warn!(
            source = status.source.as_str(),
            requested = status.requested.as_str(),
            effective = status.effective.as_str(),
            ?reason,
            "log policy application failed: {error}"
        ),
        None => info!(
            source = status.source.as_str(),
            requested = status.requested.as_str(),
            effective = status.effective.as_str(),
            ?reason,
            "log policy applied"
        ),
    }
}

/// Applies one log-only sing-box change through the same preflight, promotion,
/// process replacement, probation and rollback path as a configuration apply.
/// The desired revision is untouched; only the local `log.level` overlay moves.
pub(crate) async fn apply_singbox_log_overlay(
    config: &mut ConfigManager,
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    overlay: LogOverlay,
    probation: Duration,
) -> Result<(), String> {
    if !config.has_active_config() {
        return Err("no active sing-box configuration to overlay".to_string());
    }
    if manager.is_some() {
        warn!(
            level = overlay.effective.as_str(),
            "applying a sing-box log level; the process restarts briefly"
        );
    }
    config
        .stage_log_overlay(overlay)
        .map_err(|error| error.to_string())?;
    if let Err(error) = check_config(bin, config.candidate_path()).await {
        return Err(error.to_string());
    }
    config
        .promote_candidate()
        .map_err(|error| error.to_string())?;

    if !config.active_has_listeners() {
        if let Some(current) = manager.take() {
            current.shutdown().await;
        }
        config
            .commit_log_overlay()
            .map_err(|error| error.to_string())?;
        config.set_runtime_confirmed(false);
        return Ok(());
    }

    if let Some(current) = manager.take() {
        current.shutdown().await;
    }
    match SingBoxManager::start(bin.to_path_buf(), config.config_path().clone()).await {
        Ok(started) => *manager = Some(started),
        Err(error) => {
            let rolled_back = config.rollback().unwrap_or(false);
            restore_runtime(manager, bin, config, rolled_back, probation).await;
            return Err(error.to_string());
        }
    }

    tokio::time::sleep(probation).await;
    if manager.as_ref().map(SingBoxManager::state) == Some(ProcessState::Running) {
        config
            .commit_log_overlay()
            .map_err(|error| error.to_string())?;
        config.set_runtime_confirmed(true);
        Ok(())
    } else {
        let rolled_back = config.rollback().unwrap_or(false);
        restore_runtime(manager, bin, config, rolled_back, probation).await;
        Err("sing-box did not become healthy with the new log level".to_string())
    }
}

async fn sync_config(
    config: &mut ConfigManager,
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    status: &mut AgentStatus,
) -> Result<AgentPolicy> {
    let fetched = config.fetch().await.map_err(|error| {
        record_config_error(config, status, &error);
        anyhow::Error::new(error)
    })?;
    apply_fetched(
        config,
        manager,
        bin,
        status,
        fetched,
        RUNTIME_PROBATION,
        None,
    )
    .await
}

/// Records a failed reconcile so the next heartbeat or config acknowledgement
/// reports it. Shared by the HTTP poll path and the WebSocket v2 path.
pub(crate) fn record_config_error(
    config: &ConfigManager,
    status: &mut AgentStatus,
    error: &ConfigError,
) {
    status.config_state = "apply_failed";
    status.observed_revision = config.observed_revision().map(str::to_owned);
    status.error = Some(ReportedError {
        phase: error.phase,
        code: error.code,
        message: error.message.clone(),
        node_id: error.node_id.clone(),
        occurred_at: Utc::now(),
    });
}

/// Starts sing-box from the committed config on disk, if there is one. A config
/// that fails preflight or launch is marked for re-apply, so the next reconcile
/// cannot skip it.
pub(crate) async fn start_last_known_good(
    config: &mut ConfigManager,
    bin: &Path,
) -> (Option<SingBoxManager>, Option<String>) {
    if !config.has_active_config() {
        return (None, config.startup_error().map(str::to_owned));
    }
    match check_config(bin, config.config_path()).await {
        Ok(()) => {
            match SingBoxManager::start(bin.to_path_buf(), config.config_path().clone()).await {
                Ok(manager) => (Some(manager), config.startup_error().map(str::to_owned)),
                Err(error) => {
                    error!("failed to start last-known-good config: {error}");
                    config.mark_needs_reapply();
                    (None, Some(error.to_string()))
                }
            }
        }
        Err(error) => {
            error!("last-known-good config failed startup preflight: {error}");
            config.mark_needs_reapply();
            (None, Some(error.to_string()))
        }
    }
}

/// Native counterpart of [`apply_fetched`]. The local candidate is preflighted
/// with the committed release binary, copied into protected storage, trialled
/// through the helper, and committed only after the helper proves the same
/// invocation still serves. The local active/last-known-good files advance only
/// after the service commit succeeds.
async fn apply_native_fetched(
    config: &mut ConfigManager,
    bin: &Path,
    status: &mut AgentStatus,
    fetched: FetchStatus,
    probation: Duration,
    native: &NativeRuntime,
    mut metering: Option<&mut NativeMetering>,
) -> Result<AgentPolicy> {
    let (policy, candidate) = match fetched {
        FetchStatus::Unchanged(policy) => {
            status.observed_revision = config.observed_revision().map(str::to_owned);
            let instance = match native.runtime_instance().await {
                Ok(instance) => instance,
                Err(error) => {
                    status.config_state = "apply_failed";
                    status.error = Some(ReportedError {
                        phase: "native_reconcile",
                        code: "SERVICE_CONTROL_UNAVAILABLE",
                        message: error.to_string(),
                        node_id: None,
                        occurred_at: Utc::now(),
                    });
                    return Ok(policy);
                }
            };
            if instance.is_some() && config.applied_revision().is_some() {
                status.config_state = "applied";
                status.error = None;
            }
            return Ok(policy);
        }
        FetchStatus::Updated { policy, candidate } => (policy, candidate),
    };
    status.observed_revision = Some(candidate.revision.clone());

    let preflight_binary = match native.committed_binary().await {
        Ok(Some(path)) => path,
        Ok(None) => bin.to_path_buf(),
        Err(error) => {
            status.config_state = "apply_failed";
            status.error = Some(ReportedError {
                phase: "native_reconcile",
                code: "SERVICE_CONTROL_UNAVAILABLE",
                message: error.to_string(),
                node_id: None,
                occurred_at: Utc::now(),
            });
            return Ok(policy);
        }
    };
    if let Err(error) = check_config(&preflight_binary, config.candidate_path()).await {
        let message = error.to_string();
        let node_id = node_id_from_error(&message, &candidate);
        status.config_state = "rejected";
        config.mark_candidate_error(&candidate, "preflight", &message);
        status.error = Some(ReportedError {
            phase: "preflight",
            code: "SINGBOX_CONFIG_INVALID",
            node_id,
            message,
            occurred_at: Utc::now(),
        });
        return Ok(policy);
    }

    let classification = match config.candidate_inbound_classification() {
        Ok(classification) => classification,
        Err(error) => {
            let message = format!("cannot classify the candidate's committed inbounds: {error}");
            status.config_state = "rejected";
            config.mark_candidate_error(&candidate, "metering", &message);
            status.error = Some(ReportedError {
                phase: "preflight",
                code: "METERING_CLASSIFICATION_UNAVAILABLE",
                message,
                node_id: None,
                occurred_at: Utc::now(),
            });
            return Ok(policy);
        }
    };
    // A zero-user config tears down listeners and has nothing to bill, so a
    // broken metering worker must not strand it. Any billable inbound still
    // requires the worker and a complete classification.
    if !classification.is_empty() {
        let Some(metering) = metering.as_deref_mut() else {
            status.config_state = "apply_failed";
            config.mark_candidate_error(
                &candidate,
                "metering",
                "the restart-safe metering worker is unavailable",
            );
            status.error = Some(ReportedError {
                phase: "apply",
                code: "METERING_UNAVAILABLE",
                message: "native activation requires the restart-safe metering worker".to_string(),
                node_id: None,
                occurred_at: Utc::now(),
            });
            return Ok(policy);
        };
        if let Err(error) = metering.require_ready(&classification) {
            status.config_state = "rejected";
            config.mark_candidate_error(&candidate, "metering", &error.to_string());
            status.error = Some(ReportedError {
                phase: "preflight",
                code: "METERING_UNAVAILABLE",
                message: error.to_string(),
                node_id: None,
                occurred_at: Utc::now(),
            });
            return Ok(policy);
        }
    }

    if let Err(error) = native.enable().await {
        status.config_state = "apply_failed";
        config.mark_candidate_error(&candidate, "native_enable", &error.to_string());
        status.error = Some(ReportedError {
            phase: "apply",
            code: "SERVICE_CONTROL_UNAVAILABLE",
            message: error.to_string(),
            node_id: None,
            occurred_at: Utc::now(),
        });
        return Ok(policy);
    }

    let record = match native.stage_candidate_config(config.candidate_path()).await {
        Ok(record) => record,
        Err(error) => {
            status.config_state = "apply_failed";
            config.mark_candidate_error(&candidate, "native_promote", &error.to_string());
            status.error = Some(ReportedError {
                phase: "promote",
                code: "CONFIG_PROMOTE_FAILED",
                message: error.to_string(),
                node_id: None,
                occurred_at: Utc::now(),
            });
            return Ok(policy);
        }
    };
    if let Some(metering) = metering.as_deref_mut() {
        metering.register(
            record.generation,
            classification,
            StatsEndpoint::new(
                config.api_endpoint().addr.clone(),
                config.api_endpoint().secret.clone(),
            ),
        );
    }
    if let Err(error) = native.begin_trial(record.clone(), probation).await {
        let _ = native.rollback().await;
        if let Some(metering) = metering.as_deref_mut() {
            metering.observe(native).await;
        }
        status.config_state = "apply_failed";
        config.mark_candidate_error(&candidate, "native_trial", &error.to_string());
        status.error = Some(ReportedError {
            phase: "apply",
            code: "SINGBOX_START_FAILED",
            message: error.to_string(),
            node_id: None,
            occurred_at: Utc::now(),
        });
        return Ok(policy);
    }
    if let Some(metering) = metering.as_deref_mut() {
        metering.observe(native).await;
    }

    tokio::time::sleep(probation).await;
    match native.commit_and_confirm(record.generation).await {
        Ok(()) => {
            config.promote_candidate()?;
            config.commit_applied(&candidate)?;
            config.set_runtime_confirmed(true);
            status.config_state = "applied";
            status.error = None;
            if let Some(metering) = metering.as_deref_mut() {
                metering.observe(native).await;
            }
            info!(revision = %candidate.revision, "sing-box config {} applied natively", candidate.revision);
        }
        Err(error) => {
            let _ = native.rollback().await;
            if let Some(metering) = metering {
                metering.observe(native).await;
            }
            config.mark_candidate_error(
                &candidate,
                "health",
                "native candidate did not survive probation or the invocation changed",
            );
            status.config_state = "apply_failed";
            status.error = Some(ReportedError {
                phase: "health",
                code: "SINGBOX_HEALTH_CHECK_FAILED",
                message: error.to_string(),
                node_id: None,
                occurred_at: Utc::now(),
            });
        }
    }
    Ok(policy)
}

/// The tasks that only the opt-in native backend performs: the runtime
/// adapter and its one metering bridge. Keeping them together keeps the
/// ordinary apply signature from growing another backend-specific argument.
pub(crate) struct NativeApply<'a> {
    pub(crate) runtime: &'a NativeRuntime,
    pub(crate) metering: Option<&'a mut NativeMetering>,
}

/// Applies a compiled desired state with every safety invariant: candidate
/// preflight, promotion, process replacement, probation, then commit or
/// rollback. The HTTP poll path and the WebSocket v2 snapshot path both use it.
pub(crate) async fn apply_fetched(
    config: &mut ConfigManager,
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    status: &mut AgentStatus,
    fetched: FetchStatus,
    probation: Duration,
    native: Option<NativeApply<'_>>,
) -> Result<AgentPolicy> {
    if let Some(NativeApply { runtime, metering }) = native {
        return apply_native_fetched(config, bin, status, fetched, probation, runtime, metering)
            .await;
    }
    let (policy, candidate) = match fetched {
        FetchStatus::Unchanged(policy) => {
            status.observed_revision = config.observed_revision().map(str::to_owned);
            if manager.is_none() && config.has_active_config() {
                let preflight = check_config(bin, config.config_path()).await;
                match preflight {
                    Err(error) => {
                        status.config_state = "rejected";
                        config.mark_needs_reapply();
                        status.error = Some(ReportedError {
                            phase: "startup",
                            code: "LKG_CONFIG_INVALID",
                            message: error.to_string(),
                            node_id: None,
                            occurred_at: Utc::now(),
                        });
                    }
                    Ok(()) => {
                        if !config.active_has_listeners() {
                            config.set_runtime_confirmed(false);
                            status.error = None;
                        } else {
                            match SingBoxManager::start(
                                bin.to_path_buf(),
                                config.config_path().clone(),
                            )
                            .await
                            {
                                Ok(started) => {
                                    *manager = Some(started);
                                    status.error = None;
                                }
                                Err(e) => {
                                    error!("failed to start existing sing-box config: {e}");
                                    config.mark_needs_reapply();
                                    status.error = Some(ReportedError {
                                        phase: "startup",
                                        code: "SINGBOX_START_FAILED",
                                        message: e.to_string(),
                                        node_id: None,
                                        occurred_at: Utc::now(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
            if (manager.is_some() || !config.active_has_listeners())
                && config.applied_revision().is_some()
            {
                // A successful reconcile proves the earlier transport error
                // is no longer current. Keep runtime health separate from the
                // config state; heartbeat will still report crash loops.
                status.config_state = "applied";
                status.error = None;
            }
            return Ok(policy);
        }
        FetchStatus::Updated { policy, candidate } => (policy, candidate),
    };
    status.observed_revision = Some(candidate.revision.clone());

    if let Err(e) = check_config(bin, config.candidate_path()).await {
        let message = e.to_string();
        let node_id = node_id_from_error(&message, &candidate);
        error!(
            revision = %candidate.revision,
            node_id = node_id.as_deref().unwrap_or("unknown"),
            "sing-box candidate config rejected: {message}"
        );
        status.config_state = "rejected";
        config.mark_candidate_error(&candidate, "preflight", &message);
        status.error = Some(ReportedError {
            phase: "preflight",
            code: "SINGBOX_CONFIG_INVALID",
            node_id,
            message,
            occurred_at: Utc::now(),
        });
        return Ok(policy);
    }

    if let Err(e) = config.promote_candidate() {
        error!(
            revision = %candidate.revision,
            "failed to promote sing-box candidate config: {e}"
        );
        status.config_state = "apply_failed";
        status.error = Some(ReportedError {
            phase: "promote",
            code: "CONFIG_PROMOTE_FAILED",
            message: e.to_string(),
            node_id: None,
            occurred_at: Utc::now(),
        });
        config.mark_candidate_error(&candidate, "promote", &e.to_string());
        let _ = config.rollback();
        return Ok(policy);
    }

    // Replace the process instead of relying on SIGHUP. A successful signal
    // only proves delivery: sing-box may reject the new file and keep serving
    // the previous in-memory config. Starting a new process proves that the
    // promoted config is the one actually running before we acknowledge it.
    if let Some(current) = manager.take() {
        current.shutdown().await;
    }
    if !candidate.has_listeners {
        // When a server has no active listeners (e.g., newly added server or
        // inbounds with zero entitled users), sing-box has nothing to serve and
        // may exit immediately; commit the validated empty config as cleanly idle.
        config.commit_applied(&candidate)?;
        config.set_runtime_confirmed(false);
        status.config_state = "applied";
        status.error = None;
        info!(
            "sing-box config {} applied (idle: no active listeners)",
            candidate.revision
        );
        return Ok(policy);
    }
    let apply_result =
        match SingBoxManager::start(bin.to_path_buf(), config.config_path().clone()).await {
            Ok(started) => {
                *manager = Some(started);
                Ok(())
            }
            Err(error) => Err(error),
        };

    if let Err(e) = apply_result {
        error!(
            revision = %candidate.revision,
            "failed to apply sing-box candidate config: {e}"
        );
        config.mark_candidate_error(&candidate, "apply", &e.to_string());
        let rolled_back = config.rollback().unwrap_or(false);
        restore_runtime(manager, bin, config, rolled_back, probation).await;
        status.config_state = "apply_failed";
        status.error = Some(ReportedError {
            phase: "apply",
            code: "SINGBOX_START_FAILED",
            message: e.to_string(),
            node_id: None,
            occurred_at: Utc::now(),
        });
        return Ok(policy);
    }

    // Only commit the candidate after the replacement process survives the
    // health window.
    tokio::time::sleep(probation).await;
    if manager.as_ref().map(SingBoxManager::state) == Some(ProcessState::Running) {
        config.commit_applied(&candidate)?;
        config.set_runtime_confirmed(true);
        status.config_state = "applied";
        status.error = None;
        info!("sing-box config {} applied", candidate.revision);
    } else {
        let rolled_back = config.rollback()?;
        config.mark_candidate_error(
            &candidate,
            "health",
            "candidate did not become healthy during probation",
        );
        restore_runtime(manager, bin, config, rolled_back, probation).await;
        error!(
            revision = %candidate.revision,
            rolled_back,
            "sing-box candidate failed its health check"
        );
        status.config_state = "apply_failed";
        status.error = Some(ReportedError {
            phase: "health",
            code: "SINGBOX_HEALTH_CHECK_FAILED",
            message: if rolled_back {
                "candidate did not become healthy; restored last-known-good config".to_string()
            } else {
                "candidate did not become healthy and no last-known-good config exists".to_string()
            },
            node_id: None,
            occurred_at: Utc::now(),
        });
    }
    Ok(policy)
}

/// One reconcile pass shared by the HTTP poll timer and a `config.notify`
/// push: fetch, apply with the full safety invariants, then reconcile updates.
/// Returns true when the agent replaced itself and must exit.
async fn config_cycle(
    config: &mut ConfigManager,
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    status: &mut AgentStatus,
    policy: &mut AgentPolicy,
    updates: &mut UpdateManager,
    sing_box_version: &mut Option<String>,
) -> bool {
    match sync_config(config, manager, bin, status).await {
        Ok(next) => *policy = next,
        Err(error) => error!("config sync failed: {error}"),
    }
    reconcile_updates(updates, policy, manager, bin, config, sing_box_version).await
}

#[expect(
    clippy::too_many_arguments,
    reason = "mirrors the reconciliation context passed to heartbeat"
)]
async fn exit_for_restart(
    manager: Option<SingBoxManager>,
    client: &client::Client,
    config: &mut ConfigManager,
    status: &AgentStatus,
    policy: &AgentPolicy,
    sing_box_version: Option<&str>,
    updates: &UpdateManager,
    capabilities: &[&str],
) -> ! {
    heartbeat(
        client,
        config,
        manager.as_ref(),
        status,
        policy.clone(),
        sing_box_version,
        updates,
        capabilities,
    )
    .await;
    if let Some(manager) = manager {
        manager.shutdown().await;
    }
    info!("agent update installed; exiting for supervisor restart");
    std::process::exit(AGENT_RESTART_EXIT_CODE);
}

fn refresh_hello(
    snapshot: &Arc<Mutex<HelloSnapshot>>,
    config: &ConfigManager,
    updates: &UpdateManager,
) {
    snapshot
        .lock()
        .expect("hello snapshot lock")
        .refresh(config, updates);
}

/// The `hello` payload is rebuilt before every connect so a reconnect carries
/// the current applied revision, certificate deployments and update state.
#[derive(Debug, Clone)]
struct HelloSnapshot {
    payload: HelloPayload,
}

impl HelloSnapshot {
    fn capture(config: &ConfigManager, updates: &UpdateManager, capabilities: &[&str]) -> Self {
        let mut snapshot = Self {
            payload: HelloPayload {
                agent_version: AGENT_VERSION.to_string(),
                agent_build_id: AGENT_BUILD_ID.to_string(),
                capabilities: capabilities
                    .iter()
                    .map(|capability| capability.to_string())
                    .collect(),
                applied_revision: None,
                certificate_deployments: Vec::new(),
                updates: None,
            },
        };
        snapshot.refresh(config, updates);
        snapshot
    }

    fn refresh(&mut self, config: &ConfigManager, updates: &UpdateManager) {
        self.payload.applied_revision = config.applied_revision().map(str::to_owned);
        self.payload.certificate_deployments = config
            .deployments()
            .iter()
            .map(certificate_deployment)
            .collect();
        self.payload.updates = Some(update_status_payload_from(
            updates.agent_status(),
            updates.singbox_status(),
        ));
    }

    fn payload(&self) -> HelloPayload {
        self.payload.clone()
    }
}

struct SharedHello(Arc<Mutex<HelloSnapshot>>);

impl ws::HelloSource for SharedHello {
    fn hello(&self) -> HelloPayload {
        self.0.lock().expect("hello snapshot lock").payload()
    }
}

pub(crate) fn certificate_deployment(
    deployment: &config::DeploymentRecord,
) -> CertificateDeployment {
    CertificateDeployment {
        certificate_id: deployment.certificate_id.clone(),
        generation: deployment.generation,
        fingerprint_sha256: deployment.fingerprint_sha256.clone(),
        installed: deployment.installed,
        in_use: deployment.in_use,
        error_phase: deployment.error_phase.clone(),
        error_message: deployment.error_message.clone(),
    }
}

fn update_state_payload(status: &UpdateStatus) -> UpdateStatePayload {
    UpdateStatePayload {
        target_version: status.target_version.clone(),
        state: status.state.as_str().to_string(),
        message: status.message.clone(),
        checked_at: status.checked_at,
    }
}

pub(crate) fn update_status_payload_from(
    agent: &UpdateStatus,
    singbox: &UpdateStatus,
) -> UpdateStatusPayload {
    UpdateStatusPayload {
        agent: Some(update_state_payload(agent)),
        sing_box: Some(update_state_payload(singbox)),
    }
}

/// Applies the control plane's negotiated intervals. The welcome values are
/// authoritative for cadence but are clamped exactly like the HTTP document.
fn apply_ws_policy(welcome: &WelcomePayload, policy: &mut AgentPolicy) {
    policy.config_poll_interval_seconds = welcome.poll_interval_seconds.clamp(5, 86_400);
    policy.heartbeat_interval_seconds = welcome.heartbeat_interval_seconds.clamp(5, 3_600);
}

/// Runs one `update.trigger` through the ordinary reconciler. A missing
/// version means "resolve latest"; a single-target trigger never touches the
/// other binary. The v1 and v2 transports share this policy translation.
pub(crate) async fn apply_update_trigger(
    trigger: UpdateTriggerPayload,
    updates: &mut UpdateManager,
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    config: &mut ConfigManager,
    sing_box_version: &mut Option<String>,
    policy: &AgentPolicy,
) -> bool {
    if trigger.force {
        match trigger.target {
            UpdateTarget::Agent | UpdateTarget::All => updates.clear_agent_cooldown(),
            UpdateTarget::SingBox => {}
        }
        if matches!(trigger.target, UpdateTarget::SingBox | UpdateTarget::All) {
            updates.clear_singbox_cooldown();
        }
    }
    let mut targeted = policy.clone();
    targeted.desired_agent_version = match trigger.target {
        UpdateTarget::Agent | UpdateTarget::All => Some(
            trigger
                .desired_agent_version
                .clone()
                .unwrap_or_else(|| "latest".to_string()),
        ),
        UpdateTarget::SingBox => None,
    };
    targeted.desired_sing_box_version = match trigger.target {
        UpdateTarget::SingBox | UpdateTarget::All => Some(
            trigger
                .desired_sing_box_version
                .clone()
                .unwrap_or_else(|| "latest".to_string()),
        ),
        UpdateTarget::Agent => None,
    };
    reconcile_updates(updates, &targeted, manager, bin, config, sing_box_version).await
}

/// Dispatches a pushed frame through the same reconcilers the poll timer uses.
///
/// `config.notify` re-fetches the full v3 document (never trusting the push
/// payload as config) and then acks the committed or failed revision.
/// `update.trigger` runs the ordinary update reconciler and acks nothing; the
/// status observer streams transitions back over the socket.
#[expect(
    clippy::too_many_arguments,
    reason = "legacy event handler coordinates all v1 subsystems"
)]
async fn handle_ws_frame(
    message: AgentMessage,
    client: &client::Client,
    config: &mut ConfigManager,
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    status: &mut AgentStatus,
    policy: &mut AgentPolicy,
    updates: &mut UpdateManager,
    sing_box_version: &mut Option<String>,
    sink: &dyn AgentCommandSink,
    acme: &Arc<AcmeManager>,
    capabilities: &[&str],
    pty: &mut pty::PtyManager,
) {
    match message {
        AgentMessage::ConfigNotify(notify) => {
            info!(
                revision_seq = notify.desired_revision_seq,
                revision = %notify.desired_revision,
                reason = notify.reason.as_deref().unwrap_or("unspecified"),
                "config push received; reconciling immediately"
            );
            let exit = config_cycle(
                config,
                manager,
                bin,
                status,
                policy,
                updates,
                sing_box_version,
            )
            .await;
            send_config_ack(sink, config, status);
            if exit {
                exit_for_restart(
                    manager.take(),
                    client,
                    config,
                    status,
                    policy,
                    sing_box_version.as_deref(),
                    updates,
                    capabilities,
                )
                .await;
            }
        }
        AgentMessage::UpdateTrigger(trigger) => {
            info!(
                target = ?trigger.target,
                force = trigger.force,
                "update push received; reconciling immediately"
            );
            let exit = apply_update_trigger(
                trigger,
                updates,
                manager,
                bin,
                config,
                sing_box_version,
                policy,
            )
            .await;
            if exit {
                exit_for_restart(
                    manager.take(),
                    client,
                    config,
                    status,
                    policy,
                    sing_box_version.as_deref(),
                    updates,
                    capabilities,
                )
                .await;
            }
        }
        AgentMessage::Welcome(welcome) => {
            apply_ws_policy(&welcome, policy);
        }
        AgentMessage::Hello(_)
        | AgentMessage::Ping(_)
        | AgentMessage::Pong(_)
        | AgentMessage::ConfigAck(_)
        | AgentMessage::UpdateStatus(_) => {}
        AgentMessage::AcmeIssue(issue) => {
            info!(
                job_id = %issue.job_id,
                certificate_id = %issue.certificate_id,
                generation = issue.generation,
                challenge = %issue.challenge_type,
                "ACME issuance job received"
            );
            if let Err(error) = acme.handle_issue(issue).await {
                warn!(
                    phase = error.phase.as_str(),
                    "ACME job rejected: {}", error.message
                );
            }
        }
        AgentMessage::AcmeDnsAck(ack) => {
            acme.handle_dns_ack(DnsAck {
                job_id: ack.job_id,
                fqdn: ack.fqdn,
                txt_value: ack.txt_value,
                accepted: ack.accepted,
                error: ack.error,
            })
            .await;
        }
        AgentMessage::Pty(frame) => {
            handle_pty_frame(frame, pty, sink);
        }
        AgentMessage::Telemetry(frame) | AgentMessage::Acme(frame) => {
            tracing::debug!(frame_type = %frame.frame_type, "ignoring reserved websocket channel");
        }
        AgentMessage::Unknown { frame_type } => {
            tracing::debug!(frame_type = %frame_type, "ignoring unknown websocket frame");
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PtyOpenRequest {
    session_id: String,
    cols: u32,
    rows: u32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PtyDataRequest {
    session_id: String,
    data: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PtyResizeRequest {
    session_id: String,
    cols: u32,
    rows: u32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PtyCloseRequest {
    session_id: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyDataPayload<'a> {
    session_id: &'a str,
    data: &'a str,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyStartedPayload<'a> {
    session_id: &'a str,
    shell: &'a str,
    user: &'a str,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyExitPayload<'a> {
    session_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signal: Option<&'a str>,
    reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<&'a str>,
}

pub(crate) fn handle_pty_frame(
    frame: blossom_ws_core::ReservedFrame,
    manager: &mut pty::PtyManager,
    sink: &dyn AgentCommandSink,
) {
    match frame.frame_type.as_str() {
        frame_type::PTY_OPEN => {
            let Ok(payload) = serde_json::from_value::<PtyOpenRequest>(frame.payload) else {
                warn!("ignoring pty.open with an invalid payload");
                return;
            };
            let dimensions = pty::PtyDimensions::clamped(payload.cols, payload.rows);
            match manager.open(&payload.session_id, dimensions) {
                Ok(started) => send_pty_started(sink, &payload.session_id, &started),
                Err(error) => {
                    warn!(
                        session = %payload.session_id,
                        "pty.open rejected: {error}"
                    );
                    send_pty_exit(
                        sink,
                        pty::PtyExit {
                            session_id: payload.session_id,
                            reason: error.exit_reason(),
                            code: None,
                            signal: None,
                            detail: Some(bounded_detail(&error.to_string())),
                        },
                    );
                }
            }
        }
        frame_type::PTY_DATA => {
            let Ok(payload) = serde_json::from_value::<PtyDataRequest>(frame.payload) else {
                warn!("ignoring pty.data with an invalid payload");
                return;
            };
            if payload.data.len() > pty::MAX_INPUT_FRAME_BYTES {
                if let Some(exit) =
                    manager.close(&payload.session_id, pty::PtyExitReason::FrameTooLarge)
                {
                    send_pty_exit(sink, exit);
                }
                return;
            }
            if let Err(error) = manager.write(&payload.session_id, payload.data.as_bytes()) {
                match error {
                    pty::PtyError::InputBackpressure => {
                        warn!(
                            session = %payload.session_id,
                            "pty input queue is full; closing the session"
                        );
                        if let Some(exit) = manager
                            .close(&payload.session_id, pty::PtyExitReason::InputBackpressure)
                        {
                            send_pty_exit(sink, exit);
                        }
                    }
                    pty::PtyError::Closed => {}
                    other => {
                        warn!(
                            session = %payload.session_id,
                            "pty input failed: {other}"
                        );
                    }
                }
            }
        }
        frame_type::PTY_RESIZE => {
            let Ok(payload) = serde_json::from_value::<PtyResizeRequest>(frame.payload) else {
                warn!("ignoring pty.resize with an invalid payload");
                return;
            };
            let dimensions = pty::PtyDimensions::clamped(payload.cols, payload.rows);
            if let Err(error) = manager.resize(&payload.session_id, dimensions) {
                warn!(
                    session = %payload.session_id,
                    "pty.resize failed: {error}"
                );
            }
        }
        frame_type::PTY_CLOSE => {
            let Ok(payload) = serde_json::from_value::<PtyCloseRequest>(frame.payload) else {
                warn!("ignoring pty.close with an invalid payload");
                return;
            };
            if let Some(exit) = manager.close(&payload.session_id, pty::PtyExitReason::Closed) {
                send_pty_exit(sink, exit);
            }
        }
        other => {
            tracing::debug!(frame_type = %other, "ignoring agent-to-agent PTY frame");
        }
    }
}

pub(crate) fn handle_pty_event(
    event: pty::PtyEvent,
    manager: &mut pty::PtyManager,
    sink: &dyn AgentCommandSink,
) {
    match event {
        pty::PtyEvent::Data { session_id, data } => {
            manager.note_output(&session_id, Instant::now());
            if !send_pty_data(sink, &session_id, &data)
                && let Some(exit) =
                    manager.close(&session_id, pty::PtyExitReason::OutputBackpressure)
            {
                send_pty_exit(sink, exit);
            }
        }
        pty::PtyEvent::Exited {
            session_id,
            code,
            signal,
        } => {
            if let Some(exit) = manager.remove_exited(&session_id, code, signal) {
                send_pty_exit(sink, exit);
            }
        }
        pty::PtyEvent::ReadError { session_id } => {
            if let Some(exit) = manager.close(&session_id, pty::PtyExitReason::IoError) {
                send_pty_exit(sink, exit);
            }
        }
    }
}

fn send_pty_data(sink: &dyn AgentCommandSink, session_id: &str, data: &str) -> bool {
    if data.is_empty() {
        return true;
    }
    match AgentWsFrame::new(frame_type::PTY_DATA, PtyDataPayload { session_id, data }) {
        Ok(frame) => enqueue_pty_frame(sink, frame),
        Err(error) => {
            warn!("failed to encode pty.data: {error}");
            false
        }
    }
}

fn send_pty_started(sink: &dyn AgentCommandSink, session_id: &str, started: &pty::PtyStarted) {
    match AgentWsFrame::new(
        frame_type::PTY_STARTED,
        PtyStartedPayload {
            session_id,
            shell: &started.shell,
            user: &started.user,
        },
    ) {
        Ok(frame) => {
            let _ = enqueue_pty_frame(sink, frame);
        }
        Err(error) => warn!("failed to encode pty.started: {error}"),
    }
}

/// Startup diagnostics are short; the control plane bounds them to 256 chars.
fn bounded_detail(message: &str) -> String {
    truncate_utf8_bytes(message, 256)
}

pub(crate) fn send_pty_exit(sink: &dyn AgentCommandSink, exit: pty::PtyExit) {
    match AgentWsFrame::new(
        frame_type::PTY_EXIT,
        PtyExitPayload {
            session_id: &exit.session_id,
            code: exit.code,
            signal: exit.signal.as_deref(),
            reason: exit.reason.as_str(),
            detail: exit.detail.as_deref(),
        },
    ) {
        Ok(frame) => {
            let _ = enqueue_pty_frame(sink, frame);
        }
        Err(error) => warn!("failed to encode pty.exit: {error}"),
    }
}

fn enqueue_pty_frame(sink: &dyn AgentCommandSink, frame: AgentWsFrame) -> bool {
    match sink.enqueue(WsCommand::Send(frame)) {
        Ok(()) => true,
        Err(error) => {
            debug!("pty outbound queue backpressure: {error}");
            false
        }
    }
}

/// Sends `config.ack` with the revision the agent actually committed and the
/// current deployments. When nothing was ever committed this is the empty
/// string rather than the desired revision: the control plane must not read a
/// failed apply as an applied one.
fn send_config_ack(sink: &dyn AgentCommandSink, config: &ConfigManager, status: &AgentStatus) {
    let applied_revision = config.applied_revision().unwrap_or_default().to_string();
    let error = status.error.as_ref().map(|error| error.message.clone());
    let payload = ConfigAckPayload {
        applied_revision,
        certificate_deployments: config
            .deployments()
            .iter()
            .map(certificate_deployment)
            .collect(),
        error,
    };
    match AgentWsFrame::new(frame_type::CONFIG_ACK, payload) {
        Ok(frame) => ws::enqueue_frame(sink, frame),
        Err(error) => warn!("failed to encode config.ack: {error}"),
    }
}

/// Handle to the background WebSocket task. Dropping the task's cancellation
/// token stops the loop; [`WsLink::shutdown`] also waits for it to finish.
struct WsLink {
    events: Option<mpsc::Receiver<WsEvent>>,
    cancel: CancellationToken,
    sink: Option<Arc<ChannelCommandSink>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl WsLink {
    fn disabled() -> Self {
        Self {
            events: None,
            cancel: CancellationToken::new(),
            sink: None,
            task: None,
        }
    }

    fn take_events(&mut self) -> Option<mpsc::Receiver<WsEvent>> {
        self.events.take()
    }

    async fn shutdown(mut self) {
        if let Some(sink) = self.sink.take() {
            let _ = sink.enqueue(WsCommand::Close);
        }
        self.cancel.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

fn start_ws(
    base_url: &str,
    token: &str,
    hello: Arc<Mutex<HelloSnapshot>>,
    commands: mpsc::Receiver<WsCommand>,
    sink: Arc<ChannelCommandSink>,
) -> WsLink {
    let url = match ws_url(base_url) {
        Ok(url) => url,
        Err(error) => {
            warn!("agent websocket disabled: {error}");
            return WsLink::disabled();
        }
    };
    let token = match SensitiveHeader::bearer(token) {
        Ok(token) => token,
        Err(error) => {
            warn!("agent websocket disabled: {error}");
            return WsLink::disabled();
        }
    };
    let transport = match TokioWsTransport::new(WsTransportConfig {
        url: url.clone(),
        token,
        connect_timeout: Duration::from_secs(15),
    }) {
        Ok(transport) => transport,
        Err(error) => {
            warn!("agent websocket disabled: {error}");
            return WsLink::disabled();
        }
    };
    info!("connecting agent websocket at {url}");
    let (event_sender, event_receiver) = mpsc::channel(32);
    let cancel = CancellationToken::new();
    let task_cancel = cancel.clone();
    let task = tokio::spawn(async move {
        ws::run(
            transport,
            SharedHello(hello),
            ws::RandomJitter,
            event_sender,
            commands,
            task_cancel,
        )
        .await;
    });
    WsLink {
        events: Some(event_receiver),
        cancel,
        sink: Some(sink),
        task: Some(task),
    }
}

async fn restore_runtime(
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    config: &mut ConfigManager,
    rolled_back: bool,
    probation: Duration,
) {
    if !rolled_back || !config.has_active_config() || !config.active_has_listeners() {
        if let Some(current) = manager.take() {
            current.shutdown().await;
        }
        config.set_runtime_confirmed(false);
        return;
    }

    if let Some(current) = manager.take() {
        current.shutdown().await;
    }
    match SingBoxManager::start(bin.to_path_buf(), config.config_path().clone()).await {
        Ok(started) => *manager = Some(started),
        Err(error) => {
            error!("failed to restart last-known-good config after rollback: {error}");
            config.set_runtime_confirmed(false);
            return;
        }
    }
    tokio::time::sleep(probation).await;
    config.set_runtime_confirmed(
        manager.as_ref().map(SingBoxManager::state) == Some(ProcessState::Running),
    );
}

fn node_id_from_error(message: &str, candidate: &CandidateConfig) -> Option<String> {
    let start = message.find("inbounds[")? + "inbounds[".len();
    let end = message[start..].find(']')? + start;
    let index = message[start..end].parse::<usize>().ok()?;
    candidate.materialized_node_ids.get(index).cloned()
}

fn reconcile_reporter(
    endpoint: &blossom_config::ApiEndpoint,
    reporter: &mut Option<TrafficReporter>,
    traffic_dir: &Path,
) {
    if let Some(current) = reporter.as_mut() {
        if let Err(error) = current.update_endpoint(&endpoint.addr, endpoint.secret.as_deref()) {
            error!("failed to update traffic stream endpoint: {error}");
        }
        return;
    }
    match TrafficReporter::new(
        endpoint.addr.clone(),
        endpoint.secret.clone(),
        traffic_dir.to_path_buf(),
    ) {
        Ok(created) => {
            info!("traffic reporting enabled");
            *reporter = Some(created);
        }
        Err(error) => error!("failed to enable traffic reporting: {error}"),
    }
}

pub(crate) async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut terminate = signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler");
        tokio::select! {
            _ = signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = signal::ctrl_c().await;
    }
}

/// Applies version directives from the polled agent document. Returns true
/// when the agent replaced itself and must exit for the supervisor.
///
/// sing-box is updated first: its candidate is preflighted against the active
/// config, the old process is stopped, and the new binary must survive the same
/// probation as a config candidate. A failed probation restores the previous
/// binary and process.
pub(crate) async fn reconcile_updates(
    updates: &mut UpdateManager,
    policy: &AgentPolicy,
    manager: &mut Option<SingBoxManager>,
    bin: &Path,
    config: &mut ConfigManager,
    sing_box_version: &mut Option<String>,
) -> bool {
    if let Some(desired) = policy.desired_sing_box_version.as_deref() {
        match updates
            .stage_singbox_update(desired, sing_box_version.as_deref())
            .await
        {
            Ok(Some(staged)) => {
                let preflight = if config.has_active_config() {
                    check_config(&staged.path, config.config_path()).await
                } else {
                    Ok(())
                };
                if let Err(error) = preflight {
                    let _ = std::fs::remove_file(&staged.path);
                    updates.singbox_update_failed(
                        desired,
                        &format!("sing-box preflight failed: {error}"),
                    );
                    error!("sing-box {} preflight failed: {error}", staged.version);
                } else {
                    if let Some(current) = manager.take() {
                        current.shutdown().await;
                    }
                    if let Err(error) = updates.install_singbox(&staged, bin, desired) {
                        error!("failed to install sing-box {}: {error}", staged.version);
                        *manager = start_singbox_if_configured(bin, config).await;
                    } else {
                        let mut healthy = true;
                        if config.has_active_config() && config.active_has_listeners() {
                            match SingBoxManager::start(
                                bin.to_path_buf(),
                                config.config_path().clone(),
                            )
                            .await
                            {
                                Ok(started) => {
                                    *manager = Some(started);
                                    tokio::time::sleep(RUNTIME_PROBATION).await;
                                    healthy = manager.as_ref().map(SingBoxManager::state)
                                        == Some(ProcessState::Running);
                                }
                                Err(error) => {
                                    error!("failed to start sing-box {}: {error}", staged.version);
                                    healthy = false;
                                }
                            }
                        }
                        if healthy {
                            *sing_box_version = singbox_version(bin).await;
                            updates.singbox_update_succeeded(&staged.version);
                            info!("sing-box updated to {}", staged.version);
                        } else {
                            if let Some(current) = manager.take() {
                                current.shutdown().await;
                            }
                            let backup = bin.with_extension("prev");
                            if backup.exists()
                                && let Err(error) = std::fs::rename(&backup, bin)
                            {
                                error!("failed to restore previous sing-box: {error}");
                            }
                            *sing_box_version = singbox_version(bin).await;
                            *manager = start_singbox_if_configured(bin, config).await;
                            updates.singbox_update_failed(
                                desired,
                                "new sing-box did not become healthy; restored previous binary",
                            );
                        }
                    }
                }
            }
            Ok(None) => {}
            Err(error) => error!("sing-box update failed: {error}"),
        }
    }

    if let Some(desired) = policy.desired_agent_version.as_deref() {
        let executable = match std::env::current_exe() {
            Ok(path) => path,
            Err(error) => {
                error!("cannot determine agent executable for self-update: {error}");
                return false;
            }
        };
        match updates.maybe_update_agent(desired, &executable).await {
            Ok(restart) => return restart,
            Err(error) => error!("agent update failed: {error}"),
        }
    }
    false
}

async fn start_singbox_if_configured(bin: &Path, config: &ConfigManager) -> Option<SingBoxManager> {
    if !config.has_active_config() || !config.active_has_listeners() {
        return None;
    }
    match SingBoxManager::start(bin.to_path_buf(), config.config_path().clone()).await {
        Ok(manager) => Some(manager),
        Err(error) => {
            error!("failed to restart sing-box after binary update: {error}");
            None
        }
    }
}

fn update_status_body(status: &UpdateStatus) -> client::types::AgentHeartbeatBodyUpdatesAgent {
    client::types::AgentHeartbeatBodyUpdatesAgent {
        target_version: status
            .target_version
            .as_deref()
            .and_then(|version| version.try_into().ok()),
        state: status.state.as_str().parse().expect("valid update state"),
        message: status
            .message
            .as_deref()
            .and_then(|message| message.try_into().ok()),
        checked_at: status.checked_at,
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "heartbeat mirrors the agent's reconciliation inputs"
)]
async fn heartbeat(
    client: &client::Client,
    config: &mut ConfigManager,
    manager: Option<&SingBoxManager>,
    status: &AgentStatus,
    policy: AgentPolicy,
    sing_box_version: Option<&str>,
    updates: &UpdateManager,
    capabilities: &[&str],
) {
    use client::types;

    let runtime_error = manager.and_then(|manager| {
        if manager.state() == ProcessState::CrashLoop {
            manager.last_error().map(|message| ReportedError {
                phase: "runtime",
                code: "SINGBOX_CRASH_LOOP",
                message,
                node_id: None,
                occurred_at: Utc::now(),
            })
        } else {
            None
        }
    });
    let error = runtime_error
        .as_ref()
        .or(status.error.as_ref())
        .and_then(|error| {
            Some(types::AgentHeartbeatBodyError {
                code: error.code.try_into().ok()?,
                message: error.message.clone().try_into().ok()?,
                node_id: error.node_id.as_deref().and_then(|id| id.try_into().ok()),
                occurred_at: Some(error.occurred_at),
                phase: error.phase.try_into().ok()?,
            })
        });
    let runtime_state = manager
        .map(SingBoxManager::state)
        .map(ProcessState::as_str)
        .unwrap_or("stopped");
    config.set_runtime_confirmed(runtime_state == "running");
    let certificate_deployments = config
        .deployments()
        .iter()
        .filter_map(|deployment| {
            Some(types::AgentHeartbeatBodyCertificateDeploymentsItem {
                certificate_id: deployment.certificate_id.as_str().try_into().ok()?,
                error_message: deployment
                    .error_message
                    .as_deref()
                    .and_then(|message| message.try_into().ok()),
                error_phase: deployment
                    .error_phase
                    .as_deref()
                    .and_then(|phase| phase.try_into().ok()),
                fingerprint_sha256: deployment.fingerprint_sha256.as_str().try_into().ok()?,
                generation: NonZeroU64::new(deployment.generation)?,
                in_use: deployment.in_use,
                installed: deployment.installed,
            })
        })
        .collect();
    let body = types::AgentHeartbeatBody {
        active_node_ids: config
            .active_node_ids()
            .iter()
            .filter_map(|id| id.as_str().try_into().ok())
            .collect(),
        agent_build_id: AGENT_BUILD_ID.parse().expect("valid compile-time build id"),
        agent_capabilities: capabilities
            .iter()
            .map(|capability| capability.parse().expect("valid capability"))
            .collect(),
        agent_version: Some(AGENT_VERSION.to_string()),
        applied_at: config.applied_at(),
        applied_revision: config
            .applied_revision()
            .and_then(|revision| revision.try_into().ok()),
        certificate_deployments,
        clear_active_node_ids: Some(config.active_node_ids().is_empty()),
        clear_error: Some(error.is_none() && status.config_state == "applied"),
        config_state: status.config_state.parse().ok(),
        effective_config_poll_interval_seconds: NonZeroU64::new(
            policy.config_poll_interval_seconds,
        ),
        effective_heartbeat_interval_seconds: NonZeroU64::new(policy.heartbeat_interval_seconds),
        error,
        observed_revision: status
            .observed_revision
            .as_deref()
            .and_then(|revision| revision.try_into().ok()),
        runtime_state: runtime_state.parse().ok(),
        sing_box_version: sing_box_version.map(str::to_owned),
        updates: Some(types::AgentHeartbeatBodyUpdates {
            agent: Some(update_status_body(updates.agent_status())),
            sing_box: Some(types::AgentHeartbeatBodyUpdatesSingBox {
                target_version: updates
                    .singbox_status()
                    .target_version
                    .as_deref()
                    .and_then(|version| version.try_into().ok()),
                state: updates
                    .singbox_status()
                    .state
                    .as_str()
                    .parse()
                    .expect("valid update state"),
                message: updates
                    .singbox_status()
                    .message
                    .as_deref()
                    .and_then(|message| message.try_into().ok()),
                checked_at: updates.singbox_status().checked_at,
            }),
        }),
    };
    match client.agent_heartbeat(&body).await {
        Ok(_) => info!("heartbeat ok"),
        Err(e) => error!("heartbeat failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blossom_logs::{Level as PolicyLevel, PolicyRequest, RecordingFilter};

    #[test]
    fn pty_exit_detail_is_cut_on_a_character_boundary() {
        // Each CJK character is three bytes; the wire bound is 256 bytes.
        let detail = bounded_detail(&"错".repeat(200));
        assert_eq!(detail.len(), 255);
        assert_eq!(detail.chars().count(), 85);
        assert_eq!(bounded_detail("exit failed"), "exit failed");
    }

    #[test]
    fn maps_singbox_inbound_index_back_to_node() {
        let candidate = CandidateConfig {
            revision: "sha256:test".to_string(),
            materialized_node_ids: vec!["node-a".to_string(), "node-b".to_string()],
            api_endpoint: blossom_config::ApiEndpoint {
                addr: "127.0.0.1:0".to_string(),
                secret: None,
            },
            referenced_generations: vec![],
            managed_files: vec![],
            log_level: PolicyLevel::Default,
            managed_fingerprint: None,
            managed_probe_bindings: Vec::new(),
            has_listeners: true,
        };
        assert_eq!(
            node_id_from_error(
                "decode config: inbounds[1].tls.acme: unknown provider",
                &candidate,
            ),
            Some("node-b".to_string()),
        );
    }
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn log_overlay_reloads_the_fake_process_and_keeps_the_revision() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "blossom-log-overlay-process-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let state_dir = dir.join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let logs = blossom_logs::LogStore::default();
        let policy = std::sync::Arc::new(
            LogPolicy::load(
                &state_dir,
                PolicyLevel::Info,
                RecordingFilter::new(),
                Utc::now(),
            )
            .0,
        );
        policy
            .request(
                PolicyRequest::new(PolicySource::SingBox, 1, PolicyLevel::Debug),
                Utc::now(),
            )
            .unwrap();
        let mut config = blossom_config::ConfigManager::new(
            blossom_api_client::new_client("http://127.0.0.1:1/api", "test-token")
                .expect("client builds"),
            state_dir.clone(),
            logs.clone(),
            policy.clone(),
        )
        .expect("config manager builds");
        std::fs::write(
            config.config_path(),
            serde_json::to_vec_pretty(&serde_json::json!({
                "log": {"level": "info"},
                "inbounds": [{"type": "socks", "listen": "127.0.0.1", "listen_port": 1080}]
            }))
            .unwrap(),
        )
        .unwrap();

        let level_file = dir.join("level");
        let bin = dir.join("fake-sing-box");
        std::fs::write(
            &bin,
            format!(
                "#!/bin/sh\n\
                 if [ \"$1\" = \"check\" ]; then exit 0; fi\n\
                 grep -o '\"level\": \"[a-z]*\"' \"$3\" | head -1 > '{}'\n\
                 echo 'INFO level applied'\n\
                 exec sleep 30\n",
                level_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();

        let mut manager = Some(
            blossom_process::SingBoxManager::start_with_logs(
                bin.clone(),
                config.config_path().clone(),
                logs.clone(),
            )
            .await
            .expect("fake sing-box starts"),
        );
        let overlay = policy.overlay(Utc::now());
        assert_eq!(overlay.effective, PolicyLevel::Debug);
        apply_singbox_log_overlay(
            &mut config,
            &mut manager,
            &bin,
            overlay,
            std::time::Duration::from_secs(11),
        )
        .await
        .expect("log overlay applies through the validated path");
        assert_eq!(
            manager.as_ref().map(blossom_process::SingBoxManager::state),
            Some(blossom_process::ProcessState::Running)
        );
        let active: serde_json::Value =
            serde_json::from_slice(&std::fs::read(config.config_path()).unwrap()).unwrap();
        assert_eq!(active["log"]["level"], "debug");
        let last_good: serde_json::Value =
            serde_json::from_slice(&std::fs::read(state_dir.join("last-known-good.json")).unwrap())
                .unwrap();
        assert_eq!(last_good["log"]["level"], "debug");
        let level = std::fs::read_to_string(&level_file).unwrap();
        assert!(level.contains("debug"), "{level}");
        assert_eq!(config.observed_revision(), None);
        assert_eq!(config.applied_revision(), None);

        if let Some(manager) = manager.take() {
            manager.shutdown().await;
        }
        let _ = std::fs::remove_dir_all(dir);
    }
    #[test]
    fn welcome_intervals_are_clamped_like_the_http_document() {
        let welcome = WelcomePayload {
            server_id: "srv-1".into(),
            server_name: "edge".into(),
            protocol_version: 1,
            desired_revision_seq: 1,
            desired_revision: "sha256:rev".into(),
            poll_interval_seconds: 1,
            heartbeat_interval_seconds: 100_000,
            reconnect_before_seconds: None,
        };
        let mut policy = AgentPolicy {
            config_poll_interval_seconds: 60,
            heartbeat_interval_seconds: 30,
            desired_agent_version: None,
            desired_sing_box_version: None,
        };
        apply_ws_policy(&welcome, &mut policy);
        assert_eq!(policy.config_poll_interval_seconds, 5);
        assert_eq!(policy.heartbeat_interval_seconds, 3_600);
    }
    #[test]
    fn hello_snapshot_carries_the_capabilities_and_build_id() {
        let state_dir = std::env::temp_dir().join(format!("blossom-hello-{}", std::process::id()));
        let policy = std::sync::Arc::new(
            LogPolicy::load(
                &state_dir,
                PolicyLevel::Info,
                RecordingFilter::new(),
                Utc::now(),
            )
            .0,
        );
        let config = blossom_config::ConfigManager::new(
            blossom_api_client::new_client("http://127.0.0.1:1/api", "test-token")
                .expect("client builds"),
            state_dir.clone(),
            blossom_logs::LogStore::default(),
            policy,
        )
        .expect("config manager builds");
        let updates = blossom_process::UpdateManager::new(
            blossom_process::UpdateConfig {
                state_dir: std::env::temp_dir()
                    .join(format!("blossom-hello-state-{}", std::process::id())),
                download_dir: std::env::temp_dir()
                    .join(format!("blossom-hello-downloads-{}", std::process::id())),
                github_api: "https://api.github.com".into(),
                agent_repo: "acme/blossom".into(),
                singbox_repo: "acme/sing-box".into(),
                github_token: None,
                self_update: false,
                retry_after: std::time::Duration::from_secs(3600),
            },
            "0.2.0".to_string(),
            None,
        )
        .expect("update manager builds");
        let snapshot = HelloSnapshot::capture(&config, &updates, &["ws-v1"]);
        let payload = snapshot.payload();
        assert!(payload.capabilities.iter().any(|value| value == "ws-v1"));
        assert!(!payload.agent_build_id.is_empty());
        assert!(payload.updates.is_some());
        let _ = std::fs::remove_dir_all(state_dir);
        let _ = std::fs::remove_dir_all(
            std::env::temp_dir().join(format!("blossom-hello-state-{}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(
            std::env::temp_dir().join(format!("blossom-hello-downloads-{}", std::process::id())),
        );
    }
    fn pty_open_frame(session_id: &str) -> blossom_ws_core::ReservedFrame {
        blossom_ws_core::ReservedFrame {
            frame_type: "pty.open".to_owned(),
            payload: serde_json::json!({ "sessionId": session_id, "cols": 80, "rows": 24 }),
        }
    }

    fn pty_manager(shell: Option<&str>, limit: usize) -> blossom_pty::PtyManager {
        let (events, _pty_events) = tokio::sync::mpsc::channel(8);
        let factory = blossom_pty::PortablePtyFactory::new(
            events,
            blossom_pty::LaunchConfig {
                shell: shell.map(std::path::PathBuf::from),
                working_dir: std::path::PathBuf::from("/"),
            },
            "tester".to_owned(),
        );
        blossom_pty::PtyManager::new(
            blossom_pty::PtyLimits::new(
                true,
                limit,
                blossom_pty::DEFAULT_IDLE_TIMEOUT,
                blossom_pty::DEFAULT_MAX_SESSION,
            ),
            "tester".to_owned(),
            Box::new(factory),
        )
    }

    #[tokio::test]
    async fn pty_open_answers_with_started_or_a_typed_exit() {
        use blossom_ws_core::{WsCommand, command_channel};

        let (sink, mut commands) = command_channel(8);
        let sink = std::sync::Arc::new(sink);
        let mut manager = pty_manager(Some("/bin/sh"), 1);

        super::handle_pty_frame(pty_open_frame("pty-1"), &mut manager, sink.as_ref());
        let Some(WsCommand::Send(started)) = commands.recv().await else {
            panic!("expected pty.started");
        };
        assert_eq!(started.msg_type, "pty.started");
        assert_eq!(started.payload["sessionId"], "pty-1");
        assert_eq!(started.payload["shell"], "/bin/sh");
        assert_eq!(started.payload["user"], "tester");

        super::handle_pty_frame(pty_open_frame("pty-2"), &mut manager, sink.as_ref());
        let Some(WsCommand::Send(refused)) = commands.recv().await else {
            panic!("expected pty.exit for the session limit");
        };
        assert_eq!(refused.msg_type, "pty.exit");
        assert_eq!(refused.payload["reason"], "session_limit");
        assert_eq!(refused.payload["sessionId"], "pty-2");

        let mut missing = pty_manager(Some("/nonexistent/blossom-shell"), 1);
        super::handle_pty_frame(pty_open_frame("pty-3"), &mut missing, sink.as_ref());
        let Some(WsCommand::Send(failed)) = commands.recv().await else {
            panic!("expected pty.exit for the missing shell");
        };
        assert_eq!(failed.msg_type, "pty.exit");
        assert_eq!(failed.payload["reason"], "shell_unavailable");
        assert!(
            failed.payload["detail"]
                .as_str()
                .is_some_and(|detail| detail.contains("/nonexistent/blossom-shell"))
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn empty_inbounds_snapshot_commits_without_starting_singbox() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "blossom-empty-inbounds-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let state_dir = dir.join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let logs = blossom_logs::LogStore::default();
        let policy = std::sync::Arc::new(
            LogPolicy::load(
                &state_dir,
                PolicyLevel::Info,
                RecordingFilter::new(),
                Utc::now(),
            )
            .0,
        );
        let mut config = ConfigManager::new(
            blossom_api_client::new_client("http://127.0.0.1:1/api", "test-token")
                .expect("client builds"),
            state_dir,
            logs,
            policy,
        )
        .unwrap();

        let bin = dir.join("sing-box");
        std::fs::write(
            &bin,
            "#!/bin/sh\nif [ \"$1\" = \"check\" ]; then exit 0; fi\nexit 1\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&bin, perms).unwrap();

        let revision = "1:sha256:0000000000000000000000000000000000000000000000000000000000000000";
        let snapshot = serde_json::json!({
            "apiVersion": 3,
            "agent": {
                "configPollIntervalSeconds": 5,
                "heartbeatIntervalSeconds": 5,
            },
            "desiredRevision": revision,
            "materializedNodeIds": [],
            "singboxConfig": {
                "log": { "level": "info", "timestamp": true },
                "inbounds": [],
                "outbounds": [{ "type": "direct", "tag": "direct" }],
            },
            "managedTlsBindings": [],
            "certificateArtifacts": [],
        });
        let body = serde_json::to_vec(&snapshot).unwrap();
        let fetched = config.compile_snapshot(&body, revision).unwrap();

        let mut manager = None;
        let mut status = AgentStatus {
            observed_revision: None,
            config_state: "unknown",
            error: None,
        };
        apply_fetched(
            &mut config,
            &mut manager,
            &bin,
            &mut status,
            fetched,
            Duration::from_millis(200),
            None,
        )
        .await
        .unwrap();

        assert!(manager.is_none());
        assert_eq!(status.config_state, "applied");
        assert!(status.error.is_none());
        assert_eq!(config.applied_revision(), Some(revision));
        assert!(!config.active_has_listeners());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
