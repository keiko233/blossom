//! In-process integration tests: a real local TCP "SSH" target and a mock
//! control-plane data-plane endpoint driven over real sockets.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt as _, StreamExt as _};
use serde_json::Value;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::time;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, SEC_WEBSOCKET_PROTOCOL};
use tokio_tungstenite::tungstenite::http::{HeaderMap, HeaderValue};

use blossom_ws_core::SensitiveHeader;

use crate::config::TunnelConfig;
use crate::ssrf::TargetPolicy;
use crate::wire::{
    MAX_FRAME_BYTES, SUBPROTOCOL, TUNNEL_ID_HEADER, TUNNEL_TOKEN_HEADER, WINDOW_BYTES,
};
use crate::{StaticBearer, TunnelManager, TunnelRequest};

const BANNER: &[u8] = b"SSH-2.0-MockSSH_1.0\r\n";
const TOKEN: &str = "tt_0123456789abcdef";
const WAIT: Duration = Duration::from_secs(10);

type PeerSocket = WebSocketStream<TcpStream>;

struct Accepted {
    headers: HeaderMap,
    socket: PeerSocket,
}

/// A mock `/api/agent/tunnel/ws` endpoint that echoes the subprotocol and
/// hands every upgraded socket to the test.
#[expect(
    clippy::result_large_err,
    reason = "tungstenite's handshake callback signature fixes the error type"
)]
async fn mock_plane() -> (String, mpsc::Receiver<Accepted>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (sender, receiver) = mpsc::channel(8);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let sender = sender.clone();
            tokio::spawn(async move {
                let mut headers = HeaderMap::new();
                let socket = tokio_tungstenite::accept_hdr_async(
                    stream,
                    |request: &Request, mut response: Response| {
                        assert_eq!(request.uri().path(), "/api/agent/tunnel/ws");
                        headers = request.headers().clone();
                        response.headers_mut().insert(
                            SEC_WEBSOCKET_PROTOCOL,
                            HeaderValue::from_static(SUBPROTOCOL),
                        );
                        Ok(response)
                    },
                )
                .await
                .unwrap();
                let _ = sender.send(Accepted { headers, socket }).await;
            });
        }
    });
    (format!("ws://{address}/api/agent/tunnel/ws"), receiver)
}

/// What a mock target reads before it reports and closes.
#[derive(Clone, Copy)]
enum Expect {
    Bytes(usize),
    UntilEof,
}

/// A one-connection TCP target that writes `greeting` then `payload`, and
/// reads slowly until `expect` is met.
async fn mock_target(
    greeting: &'static [u8],
    payload: Vec<u8>,
    expect: Expect,
) -> (SocketAddr, oneshot::Receiver<Vec<u8>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (sender, receiver) = oneshot::channel();
    tokio::spawn(async move {
        let Ok((stream, _)) = listener.accept().await else {
            return;
        };
        let (mut read, mut write) = stream.into_split();
        let writer = tokio::spawn(async move {
            let _ = write.write_all(greeting).await;
            let _ = write.write_all(&payload).await;
            write
        });
        let mut received = Vec::new();
        let mut buffer = vec![0u8; 8 * 1024];
        loop {
            if let Expect::Bytes(total) = expect
                && received.len() >= total
            {
                break;
            }
            match read.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(n) => received.extend_from_slice(&buffer[..n]),
            }
            // A deliberately slow target exercises the agent's buffering.
            time::sleep(Duration::from_millis(1)).await;
        }
        let write = writer.await.unwrap();
        let _ = sender.send(received);
        drop(write);
    });
    (address, receiver)
}

fn config(url: &str, policy: TargetPolicy, ports: Vec<u16>, max_tunnels: usize) -> TunnelConfig {
    TunnelConfig {
        url: url.to_string(),
        policy,
        ports,
        max_tunnels,
        idle_timeout: Duration::from_secs(30),
        max_lifetime: Duration::from_secs(60),
        connect_timeout: Duration::from_secs(5),
    }
}

fn manager(config: TunnelConfig) -> TunnelManager {
    let bearer = SensitiveHeader::bearer("agent-token").unwrap();
    TunnelManager::spawn(config, Arc::new(StaticBearer::new(bearer)))
}

fn request(tunnel_id: &str, host: &str, port: u16) -> TunnelRequest {
    TunnelRequest {
        tunnel_id: tunnel_id.to_string(),
        target_host: host.to_string(),
        target_port: port,
        tunnel_token: TOKEN.to_string(),
    }
}

async fn accept(plane: &mut mpsc::Receiver<Accepted>) -> Accepted {
    time::timeout(WAIT, plane.recv())
        .await
        .expect("agent dialed the data plane")
        .expect("mock plane is running")
}

async fn next_message(socket: &mut PeerSocket) -> Message {
    loop {
        let message = time::timeout(WAIT, socket.next())
            .await
            .expect("agent sent a frame")
            .expect("socket open")
            .expect("frame decodes");
        if !matches!(message, Message::Ping(_) | Message::Pong(_)) {
            return message;
        }
    }
}

async fn next_json(socket: &mut PeerSocket) -> Value {
    match next_message(socket).await {
        Message::Text(text) => serde_json::from_str(text.as_str()).unwrap(),
        other => panic!("expected a text frame, got {other:?}"),
    }
}

/// Expects `tunnel.error` with `code`, then a normal close naming it.
async fn expect_error(socket: &mut PeerSocket, code: &str) {
    let frame = next_json(socket).await;
    assert_eq!(frame["type"], "tunnel.error");
    assert_eq!(frame["code"], code);
    match next_message(socket).await {
        Message::Close(Some(close)) => assert_eq!(close.reason.as_str(), code),
        other => panic!("expected a close frame, got {other:?}"),
    }
}

fn pattern(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|index| (index as u8).wrapping_mul(31).wrapping_add(seed))
        .collect()
}

#[tokio::test]
async fn relays_both_directions_losslessly_under_credit_backpressure() {
    let window = WINDOW_BYTES as usize;
    let down = pattern(1024 * 1024, 7);
    let up = pattern(512 * 1024, 3);
    let (target, received) = mock_target(BANNER, down.clone(), Expect::Bytes(up.len())).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![target.port()],
        4,
    ));
    tunnels
        .submit(request("tun-1", "127.0.0.1", target.port()))
        .unwrap();

    let Accepted {
        headers,
        mut socket,
    } = accept(&mut plane).await;
    assert_eq!(headers[AUTHORIZATION], "Bearer agent-token");
    assert_eq!(headers[TUNNEL_ID_HEADER], "tun-1");
    assert_eq!(headers[TUNNEL_TOKEN_HEADER], TOKEN);
    assert_eq!(headers[SEC_WEBSOCKET_PROTOCOL], SUBPROTOCOL);

    let ready = next_json(&mut socket).await;
    assert_eq!(
        ready,
        serde_json::json!({
            "type": "tunnel.ready",
            "tunnelId": "tun-1",
            "window": WINDOW_BYTES,
            "maxFrameBytes": MAX_FRAME_BYTES,
        })
    );

    // Without any grant the agent sends exactly one window, then waits.
    let mut downstream = Vec::new();
    while downstream.len() < window {
        match next_message(&mut socket).await {
            Message::Binary(data) => {
                assert!(!data.is_empty() && data.len() <= MAX_FRAME_BYTES);
                downstream.extend_from_slice(&data);
            }
            other => panic!("unexpected frame {other:?}"),
        }
    }
    assert_eq!(downstream.len(), window, "agent overran its credit");
    assert!(
        time::timeout(Duration::from_millis(300), socket.next())
            .await
            .is_err(),
        "agent kept sending without credit"
    );

    // Each grant releases exactly that many more bytes, in order.
    let expected_total = BANNER.len() + down.len();
    let mut granted = window;
    while downstream.len() < expected_total {
        if downstream.len() == granted {
            let grant = (64 * 1024).min(expected_total - granted);
            granted += grant;
            let frame = serde_json::json!({"type": "tunnel.credit", "bytes": grant});
            socket
                .send(Message::Text(frame.to_string().into()))
                .await
                .unwrap();
        }
        match next_message(&mut socket).await {
            Message::Binary(data) => downstream.extend_from_slice(&data),
            other => panic!("unexpected frame {other:?}"),
        }
        assert!(downstream.len() <= granted, "agent overran its credit");
    }
    assert_eq!(&downstream[..BANNER.len()], BANNER);
    assert_eq!(&downstream[BANNER.len()..], &down[..]);

    // Upstream: send only within credit and wait for grants from the agent.
    let mut credit = window;
    let mut sent = 0;
    while sent < up.len() {
        if credit == 0 {
            let frame = next_json(&mut socket).await;
            assert_eq!(frame["type"], "tunnel.credit");
            credit += frame["bytes"].as_u64().unwrap() as usize;
            assert!(credit <= window, "agent granted more than a window");
            continue;
        }
        let chunk = credit.min(MAX_FRAME_BYTES).min(up.len() - sent);
        socket
            .send(Message::Binary(up[sent..sent + chunk].to_vec().into()))
            .await
            .unwrap();
        sent += chunk;
        credit -= chunk;
    }
    let delivered = time::timeout(WAIT, received).await.unwrap().unwrap();
    assert_eq!(delivered.len(), up.len());
    assert!(delivered == up, "upstream bytes were reordered or lost");

    tunnels.shutdown().await;
}

#[tokio::test]
async fn a_target_without_an_ssh_banner_is_refused() {
    let (target, _received) =
        mock_target(b"HTTP/1.1 200 OK\r\n\r\n", Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![target.port()],
        4,
    ));
    tunnels
        .submit(request("tun-http", "127.0.0.1", target.port()))
        .unwrap();
    let mut accepted = accept(&mut plane).await;
    expect_error(&mut accepted.socket, "banner_mismatch").await;
    tunnels.shutdown().await;
}

#[tokio::test]
async fn a_port_outside_the_allowlist_is_refused_before_dialing() {
    let (target, received) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![22],
        4,
    ));
    tunnels
        .submit(request("tun-port", "127.0.0.1", target.port()))
        .unwrap();
    let mut accepted = accept(&mut plane).await;
    expect_error(&mut accepted.socket, "port_not_allowed").await;
    tunnels.shutdown().await;
    // The target was never connected to.
    assert!(
        time::timeout(Duration::from_millis(200), received)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn the_production_policy_blocks_loopback_and_metadata_targets() {
    let (target, _received) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::new(Vec::new()),
        vec![target.port(), 80],
        4,
    ));
    for (id, host, port, code) in [
        ("tun-loop", "127.0.0.1", target.port(), "target_blocked"),
        ("tun-meta", "169.254.169.254", 80, "target_blocked"),
        (
            "tun-mapped",
            "[::ffff:127.0.0.1]",
            target.port(),
            "target_blocked",
        ),
        (
            "tun-octal",
            "0177.0.0.1",
            target.port(),
            "obfuscated_address",
        ),
        ("tun-private", "10.0.0.5", 80, "target_blocked"),
    ] {
        tunnels.submit(request(id, host, port)).unwrap();
        let mut accepted = accept(&mut plane).await;
        assert_eq!(accepted.headers[TUNNEL_ID_HEADER], id);
        expect_error(&mut accepted.socket, code).await;
    }
    tunnels.shutdown().await;
}

#[tokio::test]
async fn requests_over_the_concurrency_cap_are_refused() {
    let (target, _received) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![target.port()],
        1,
    ));
    tunnels
        .submit(request("tun-a", "127.0.0.1", target.port()))
        .unwrap();
    let mut first = accept(&mut plane).await;
    assert_eq!(next_json(&mut first.socket).await["type"], "tunnel.ready");

    // A duplicate of the open tunnel is ignored rather than refused.
    tunnels
        .submit(request("tun-a", "127.0.0.1", target.port()))
        .unwrap();
    tunnels
        .submit(request("tun-b", "127.0.0.1", target.port()))
        .unwrap();
    let mut second = accept(&mut plane).await;
    assert_eq!(second.headers[TUNNEL_ID_HEADER], "tun-b");
    expect_error(&mut second.socket, "capacity_exceeded").await;
    tunnels.shutdown().await;
}

#[tokio::test]
async fn granting_more_than_a_window_closes_the_tunnel() {
    // Overrunning the receive window is covered deterministically in
    // `flow.rs`; over real sockets the agent may legitimately return credit
    // first, so this checks the grant side of the same accounting.
    let (target, _received) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![target.port()],
        4,
    ));
    tunnels
        .submit(request("tun-flood", "127.0.0.1", target.port()))
        .unwrap();
    let mut accepted = accept(&mut plane).await;
    assert_eq!(
        next_json(&mut accepted.socket).await["type"],
        "tunnel.ready"
    );
    assert!(matches!(
        next_message(&mut accepted.socket).await,
        Message::Binary(_)
    ));
    let frame = serde_json::json!({"type": "tunnel.credit", "bytes": WINDOW_BYTES});
    accepted
        .socket
        .send(Message::Text(frame.to_string().into()))
        .await
        .unwrap();
    expect_error(&mut accepted.socket, "flow_control_violation").await;
    tunnels.shutdown().await;
}

#[tokio::test]
async fn an_oversized_binary_frame_closes_the_tunnel() {
    let (target, _received) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![target.port()],
        4,
    ));
    tunnels
        .submit(request("tun-big", "127.0.0.1", target.port()))
        .unwrap();
    let mut accepted = accept(&mut plane).await;
    assert_eq!(
        next_json(&mut accepted.socket).await["type"],
        "tunnel.ready"
    );
    assert!(matches!(
        next_message(&mut accepted.socket).await,
        Message::Binary(_)
    ));
    let chunk = vec![0u8; MAX_FRAME_BYTES + 1];
    accepted
        .socket
        .send(Message::Binary(chunk.into()))
        .await
        .unwrap();
    expect_error(&mut accepted.socket, "frame_too_large").await;
    tunnels.shutdown().await;
}

#[tokio::test]
async fn an_idle_tunnel_is_closed() {
    let (target, _received) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let mut settings = config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![target.port()],
        4,
    );
    settings.idle_timeout = Duration::from_millis(300);
    let tunnels = manager(settings);
    tunnels
        .submit(request("tun-idle", "127.0.0.1", target.port()))
        .unwrap();
    let mut accepted = accept(&mut plane).await;
    assert_eq!(
        next_json(&mut accepted.socket).await["type"],
        "tunnel.ready"
    );
    assert!(matches!(
        next_message(&mut accepted.socket).await,
        Message::Binary(_)
    ));
    expect_error(&mut accepted.socket, "idle_timeout").await;
    tunnels.shutdown().await;
}

#[tokio::test]
async fn shutdown_closes_open_tunnels_cleanly() {
    let (target, received) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![target.port()],
        4,
    ));
    tunnels
        .submit(request("tun-stop", "127.0.0.1", target.port()))
        .unwrap();
    let mut accepted = accept(&mut plane).await;
    assert_eq!(
        next_json(&mut accepted.socket).await["type"],
        "tunnel.ready"
    );

    let stopping = tokio::spawn(tunnels.shutdown());
    let frame = loop {
        match next_message(&mut accepted.socket).await {
            Message::Binary(_) => continue,
            Message::Text(text) => break serde_json::from_str::<Value>(text.as_str()).unwrap(),
            other => panic!("unexpected frame {other:?}"),
        }
    };
    assert_eq!(frame["code"], "agent_shutdown");
    assert!(matches!(
        next_message(&mut accepted.socket).await,
        Message::Close(_)
    ));
    // Reading on answers the close handshake.
    let _ = time::timeout(WAIT, accepted.socket.next()).await;
    time::timeout(WAIT, stopping)
        .await
        .expect("shutdown finished")
        .unwrap();
    // The target socket was released.
    let leftover = time::timeout(WAIT, received).await.unwrap().unwrap();
    assert!(leftover.is_empty());
}

#[tokio::test]
async fn close_all_stops_open_tunnels_and_keeps_admitting() {
    let (first_target, _first) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (second_target, _second) = mock_target(BANNER, Vec::new(), Expect::UntilEof).await;
    let (url, mut plane) = mock_plane().await;
    let tunnels = manager(config(
        &url,
        TargetPolicy::loopback_for_tests(),
        vec![first_target.port(), second_target.port()],
        1,
    ));
    tunnels
        .submit(request("tun-1", "127.0.0.1", first_target.port()))
        .unwrap();
    let mut first = accept(&mut plane).await;
    assert_eq!(next_json(&mut first.socket).await["type"], "tunnel.ready");
    tunnels.close_all();
    let frame = loop {
        match next_message(&mut first.socket).await {
            Message::Binary(_) => continue,
            Message::Text(text) => break serde_json::from_str::<Value>(text.as_str()).unwrap(),
            other => panic!("unexpected frame {other:?}"),
        }
    };
    assert_eq!(frame["code"], "agent_shutdown");
    let _ = time::timeout(WAIT, first.socket.next()).await;
    let _ = time::timeout(WAIT, first.socket.next()).await;

    // The freed slot admits a new tunnel.
    let admitted = async {
        loop {
            tunnels
                .submit(request("tun-2", "127.0.0.1", second_target.port()))
                .unwrap();
            let mut second = accept(&mut plane).await;
            let frame = next_json(&mut second.socket).await;
            if frame["type"] == "tunnel.ready" {
                return;
            }
            // The first tunnel's slot may not be reaped yet.
            assert_eq!(frame["code"], "capacity_exceeded");
            time::sleep(Duration::from_millis(50)).await;
        }
    };
    time::timeout(WAIT, admitted).await.expect("slot was freed");
    tunnels.shutdown().await;
}
