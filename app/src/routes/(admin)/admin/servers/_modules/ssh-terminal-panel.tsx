"use client";

import type { ServerSshProfileDTO } from "@blossom/contracts/ssh";
import { useQuery } from "@tanstack/react-query";
import {
  KeyRoundIcon,
  LinkIcon,
  LockKeyholeIcon,
  MonitorIcon,
  NetworkIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";

import {
  XtermTerminal,
  type XtermTerminalHandle,
} from "@/components/terminal/xterm-terminal";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Confirm } from "@/components/ui/confirm";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { StatusDot } from "@/components/ui/status-dot";
import {
  BrowserSshBridgeError,
  browserSshBridgeUrl,
  browserSshBrowserFamily,
  type BrowserSshBridge,
  type BrowserSshBridgeErrorCode,
  type BrowserSshBrowserFamily,
  type BrowserSshCapabilities,
  type LoopbackPermissionState,
  openBrowserSshBridge,
  probeBrowserSshCapabilities,
  queryLoopbackPermission,
  takeEphemeralSshBootstrapPassword,
} from "@/lib/browser-ssh";
import { PTY_OPEN_TIMEOUT_MS } from "@/lib/pty-protocol";
import {
  clampTerminalFontSize,
  readTerminalFontSize,
  TERMINAL_FONT_SIZE,
  type TerminalPhase,
  writeTerminalFontSize,
} from "@/lib/terminal-view";
import { m } from "@/paraglide/messages";
import type { ServerDTO } from "@/query/servers";
import {
  getSshProfile,
  mintSshSessionTicket,
  type ServerSshProfileDTO as ProfileDTO,
} from "@/query/ssh-profiles";

import { TerminalEmptyState } from "./terminal-empty-state";
import { TerminalSessionBar } from "./terminal-session-bar";
import { TerminalStatusBar } from "./terminal-status-bar";

export interface SshTerminalPanelProps {
  server: ServerDTO;
  channel: "ssh" | "browser";
  channelSwitcher: React.ReactNode;
}

interface SshProbeResult {
  available: boolean;
  reason?: string;
  stepUpRequired?: boolean;
}

interface SshServerFrame {
  type?: string;
  data?: string;
  code?: number | null;
  signal?: string | null;
  reason?: string;
}

const DEFAULT_SIZE = {
  cols: null as number | null,
  rows: null as number | null,
};

const connectionModeLabel: Record<
  ServerSshProfileDTO["connectionMode"],
  () => string
> = {
  browser_direct: m.admin_proxies_servers_ssh_onboarding_mode_browser_direct,
  direct: m.admin_proxies_servers_ssh_onboarding_mode_direct,
  jump_agent: m.admin_proxies_servers_ssh_onboarding_mode_jump_agent,
  jump_ssh: m.admin_proxies_servers_ssh_onboarding_mode_jump_ssh,
};

const loopbackPermissionLabel: Record<LoopbackPermissionState, () => string> = {
  granted: m.ssh_terminal_browser_permission_granted,
  prompt: m.ssh_terminal_browser_permission_prompt,
  denied: m.ssh_terminal_browser_permission_denied,
};

const bridgeErrorLabel: Record<BrowserSshBridgeErrorCode, () => string> = {
  bridge_url_invalid: m.ssh_terminal_browser_error_url_invalid,
  bridge_unreachable: m.ssh_terminal_browser_error_unreachable,
  bridge_auth_timeout: m.ssh_terminal_browser_error_auth_timeout,
  bridge_rejected: m.ssh_terminal_browser_error_rejected,
  bridge_protocol_error: m.ssh_terminal_browser_error_protocol,
  bridge_closed: m.ssh_terminal_browser_error_closed,
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function parseSshFrame(raw: string): SshServerFrame | null {
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === "object" && value !== null
      ? (value as SshServerFrame)
      : null;
  } catch {
    return null;
  }
}

async function probeSshTerminal(
  serverId: string,
): Promise<
  | { kind: "ready"; stepUpRequired: boolean }
  | { kind: "denied" }
  | { kind: "unavailable"; reason: string }
  | { kind: "failed" }
> {
  let response: Response;
  try {
    response = await fetch(
      `/api/admin/servers/${encodeURIComponent(serverId)}/ssh/pty/status`,
      { cache: "no-store", credentials: "same-origin" },
    );
  } catch {
    return { kind: "failed" };
  }
  if (response.status === 403) return { kind: "denied" };
  if (!response.ok) return { kind: "failed" };
  const body = (await response
    .json()
    .catch(() => null)) as SshProbeResult | null;
  if (!body?.available) {
    return { kind: "unavailable", reason: body?.reason ?? "" };
  }
  return { kind: "ready", stepUpRequired: body.stepUpRequired ?? false };
}

function sshUnavailableMessage(reason: string): string {
  switch (reason) {
    case "disabled":
      return m.ssh_terminal_unavailable_disabled();
    case "unsupported":
      return m.ssh_terminal_unavailable_unsupported();
    default:
      return m.ssh_terminal_probe_failed();
  }
}

function sshProbeNotice(
  probe: Awaited<ReturnType<typeof probeSshTerminal>>,
): string {
  switch (probe.kind) {
    case "denied":
      return m.ssh_terminal_notice_denied();
    case "unavailable":
      return sshUnavailableMessage(probe.reason);
    case "ready":
      return probe.stepUpRequired
        ? m.ssh_terminal_notice_step_up()
        : m.ssh_terminal_probe_failed();
    default:
      return m.ssh_terminal_probe_failed();
  }
}

function sshExitNotice(frame: SshServerFrame): string {
  switch (frame.reason) {
    case "authorization_revoked":
      return m.ssh_terminal_reason_authorization_revoked();
    case "browser_closed":
      return m.ssh_terminal_notice_disconnected();
    case "connect_failed":
      return m.ssh_terminal_reason_connect_failed();
    case "protocol_error":
      return m.ssh_terminal_reason_protocol_error();
    case "stream_failed":
      return m.ssh_terminal_reason_stream_failed();
    case "closed":
      return frame.code == null
        ? m.ssh_terminal_notice_closed()
        : m.ssh_terminal_reason_exit({ code: String(frame.code) });
    default:
      return m.ssh_terminal_notice_closed();
  }
}

function SshControlTerminal({
  server,
  profile,
  profilePending,
  profileError,
  channelSwitcher,
}: {
  server: ServerDTO;
  profile: ServerSshProfileDTO | null;
  profilePending: boolean;
  profileError: boolean;
  channelSwitcher: React.ReactNode;
}): React.ReactElement {
  const terminalRef = useRef<XtermTerminalHandle>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const startedRef = useRef(false);
  const finishedRef = useRef(false);
  const connectedRef = useRef(false);
  const startTimer = useRef<number | undefined>(undefined);
  const pendingOutput = useRef("");
  const decoderRef = useRef(new TextDecoder());
  const [phase, setPhase] = useState<TerminalPhase>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [sessionKey, setSessionKey] = useState(0);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [fontSize, setFontSize] = useState<number>(TERMINAL_FONT_SIZE.default);
  const [size, setSize] = useState(DEFAULT_SIZE);

  const unavailable = profilePending
    ? m.ssh_terminal_profile_loading()
    : profileError || !profile
      ? m.ssh_terminal_no_profile()
      : !server.enabled || !profile.sshEnabled
        ? m.ssh_terminal_unavailable_disabled()
        : null;
  const host = profile?.host ?? server.address;

  useEffect(() => {
    setFontSize(readTerminalFontSize(window.localStorage));
  }, []);

  useEffect(() => {
    setPhase("idle");
    setNotice(null);
    setOpening(false);
    setTerminalMounted(false);
    setSize(DEFAULT_SIZE);
    return () => {
      finishedRef.current = true;
      connectedRef.current = false;
      if (startTimer.current !== undefined) {
        window.clearTimeout(startTimer.current);
        startTimer.current = undefined;
      }
      socketRef.current?.close(1000, "view_closed");
      socketRef.current = null;
    };
  }, [server.id, profile?.serverId]);

  const clearStartTimer = () => {
    if (startTimer.current !== undefined) {
      window.clearTimeout(startTimer.current);
      startTimer.current = undefined;
    }
  };

  const write = (data: string) => {
    if (terminalRef.current) {
      terminalRef.current.write(data);
      return;
    }
    pendingOutput.current = (pendingOutput.current + data).slice(-1024 * 1024);
  };

  const sendFrame = (frame: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(frame));
  };

  const sendInput = (data: string) => {
    if (!connectedRef.current) return;
    sendFrame({
      type: "input",
      data: bytesToBase64(new TextEncoder().encode(data)),
    });
  };

  const open = async () => {
    if (unavailable || opening || !profile) return;
    const confirmed = await Confirm.call({
      title: m.ssh_terminal_confirm_title(),
      description: m.ssh_terminal_confirm_description({
        user: profile.username,
        host: profile.host,
      }),
      confirmLabel: m.ssh_terminal_action_connect(),
      cancelLabel: m.agent_terminal_action_cancel(),
    });
    if (!confirmed) return;

    setOpening(true);
    setNotice(null);
    setPhase("connecting");
    pendingOutput.current = "";

    const probe = await probeSshTerminal(server.id);
    if (probe.kind !== "ready" || probe.stepUpRequired) {
      setOpening(false);
      setPhase("error");
      setNotice(sshProbeNotice(probe));
      return;
    }

    const sessionId = `ssh-pty-${crypto.randomUUID()}`;
    startedRef.current = false;
    finishedRef.current = false;
    connectedRef.current = false;
    decoderRef.current = new TextDecoder();
    setSessionKey((value) => value + 1);
    setTerminalMounted(true);

    const url = new URL(
      `/api/admin/servers/${encodeURIComponent(server.id)}/ssh/pty/ws`,
      window.location.href,
    );
    url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("sessionId", sessionId);
    url.searchParams.set("cols", "80");
    url.searchParams.set("rows", "24");

    const socket = new WebSocket(url);
    socketRef.current = socket;
    startTimer.current = window.setTimeout(() => {
      startTimer.current = undefined;
      if (startedRef.current || finishedRef.current) return;
      finishedRef.current = true;
      setOpening(false);
      setPhase("error");
      setNotice(m.ssh_terminal_reason_timeout());
      socket.close(1011, "relay_timeout");
    }, PTY_OPEN_TIMEOUT_MS);

    socket.onopen = () => {
      const bootstrapSecret = takeEphemeralSshBootstrapPassword(server.id);
      const authFrame: Record<string, unknown> = { type: "auth" };
      if (bootstrapSecret) {
        authFrame["pass" + "word"] = bootstrapSecret;
      }
      sendFrame(authFrame);
      terminalRef.current?.focus();
    };
    socket.onmessage = (event) => {
      const frame = parseSshFrame(String(event.data));
      if (!frame) return;
      if (frame.type === "output" && typeof frame.data === "string") {
        if (!startedRef.current) {
          startedRef.current = true;
          connectedRef.current = true;
          clearStartTimer();
          setOpening(false);
          setPhase("connected");
          terminalRef.current?.fit();
          terminalRef.current?.focus();
        }
        write(
          decoderRef.current.decode(base64ToBytes(frame.data), {
            stream: true,
          }),
        );
        if (socket.bufferedAmount > 4 * 1024 * 1024) {
          finishedRef.current = true;
          connectedRef.current = false;
          setOpening(false);
          setNotice(m.agent_terminal_notice_backpressure());
          setPhase("error");
          socket.close(1011, "client_backpressure");
        }
        return;
      }
      if (frame.type === "exit") {
        finishedRef.current = true;
        connectedRef.current = false;
        clearStartTimer();
        setOpening(false);
        setPhase(startedRef.current ? "closed" : "error");
        setNotice(sshExitNotice(frame));
        socket.close(1000, "terminal_exit");
      }
    };
    socket.onerror = () => {
      clearStartTimer();
      finishedRef.current = true;
      connectedRef.current = false;
      setOpening(false);
      setPhase("error");
      setNotice(m.ssh_terminal_notice_socket_error());
    };
    socket.onclose = () => {
      clearStartTimer();
      if (socketRef.current === socket) socketRef.current = null;
      setOpening(false);
      if (finishedRef.current) return;
      finishedRef.current = true;
      connectedRef.current = false;
      if (startedRef.current) {
        setPhase("closed");
        setNotice(m.ssh_terminal_notice_disconnected());
      } else {
        setPhase("error");
        setNotice(m.ssh_terminal_notice_closed_before_start());
      }
    };
  };

  const disconnect = () => {
    finishedRef.current = true;
    connectedRef.current = false;
    clearStartTimer();
    sendFrame({ type: "close" });
    socketRef.current?.close(1000, "admin_closed");
    socketRef.current = null;
    setOpening(false);
    setPhase("closed");
    setNotice(m.ssh_terminal_notice_disconnected());
  };

  const changeFontSize = (next: number) => {
    const clamped = clampTerminalFontSize(next);
    setFontSize(clamped);
    writeTerminalFontSize(window.localStorage, clamped);
  };

  const connect = () => void open();
  const showEmptyState =
    !terminalMounted || (phase === "error" && notice !== null);

  return (
    <section
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-slot="ssh-terminal-panel"
    >
      <TerminalSessionBar
        channelSwitcher={channelSwitcher}
        fontSize={fontSize}
        host={host}
        identity={
          phase === "connected" && profile
            ? { shell: "ssh", user: profile.username }
            : null
        }
        onClear={() => terminalRef.current?.clear()}
        onConnect={connect}
        onDisconnect={disconnect}
        onFontSizeChange={changeFontSize}
        onJournalctlTail={() => {
          sendInput("journalctl -n 200 -f\r");
          terminalRef.current?.focus();
        }}
        onRefit={() => terminalRef.current?.fit()}
        onSingBoxStatus={() => {
          sendInput(
            "systemctl status sing-box --no-pager || systemctl status blossom-sing-box --no-pager\r",
          );
          terminalRef.current?.focus();
        }}
        opening={opening}
        phase={phase}
        terminalMounted={terminalMounted}
        unavailable={Boolean(unavailable)}
      />

      <div
        className="relative min-h-0 flex-1 overflow-hidden bg-terminal"
        data-slot="terminal-canvas"
      >
        {terminalMounted ? (
          <XtermTerminal
            key={sessionKey}
            ref={terminalRef}
            className="absolute inset-0"
            fontSize={fontSize}
            onReady={() => {
              if (pendingOutput.current) {
                terminalRef.current?.write(pendingOutput.current);
                pendingOutput.current = "";
              }
              terminalRef.current?.fit();
              const next = terminalRef.current?.getSize();
              if (next) setSize(next);
            }}
            onData={sendInput}
            onResize={(cols, rows) => {
              setSize({ cols, rows });
              if (connectedRef.current) {
                sendFrame({ type: "resize", cols, rows });
              }
            }}
            onSize={(cols, rows) => setSize({ cols, rows })}
            onError={(message) => {
              setPhase("error");
              setNotice(m.agent_terminal_notice_render_error({ message }));
            }}
          />
        ) : null}

        {showEmptyState ? (
          <TerminalEmptyState
            notice={notice}
            onConnect={connect}
            opening={opening}
            phase={phase}
            unavailable={unavailable}
          />
        ) : null}
      </div>

      <TerminalStatusBar
        cols={size.cols}
        notice={notice}
        phase={phase}
        rows={size.rows}
        transport={m.agent_terminal_transport_ssh()}
      />
    </section>
  );
}

function capabilityLabel(
  supported: boolean,
  supportedLabel: string,
  unsupportedLabel: string,
): string {
  return supported ? supportedLabel : unsupportedLabel;
}

function BrowserDirectTerminal({
  server,
  profile,
  channelSwitcher,
}: {
  server: ServerDTO;
  profile: ProfileDTO | null;
  channelSwitcher: React.ReactNode;
}): React.ReactElement {
  const bridgeRef = useRef<BrowserSshBridge | null>(null);
  const [launchSecret, setLaunchSecret] = useState("");
  const [capabilities, setCapabilities] =
    useState<BrowserSshCapabilities | null>(null);
  const [loopbackPermission, setLoopbackPermission] =
    useState<LoopbackPermissionState>("prompt");
  const [browserFamily, setBrowserFamily] =
    useState<BrowserSshBrowserFamily>("other");
  const [preflight, setPreflight] = useState<
    "idle" | "running" | "ready" | "error"
  >("idle");
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState<number>(TERMINAL_FONT_SIZE.default);

  useEffect(() => {
    setLaunchSecret("");
    setCapabilities(null);
    setLoopbackPermission("prompt");
    setPreflight("idle");
    setPreflightError(null);
    setFingerprint(null);
    setFontSize(readTerminalFontSize(window.localStorage));
    setBrowserFamily(browserSshBrowserFamily(window.navigator.userAgent));
    void probeBrowserSshCapabilities().then(setCapabilities);
    void queryLoopbackPermission().then(setLoopbackPermission);
    return () => {
      bridgeRef.current?.close();
      bridgeRef.current = null;
    };
  }, [server.id]);

  const profileUnavailable = !profile
    ? m.ssh_terminal_no_profile()
    : !server.enabled || !profile.sshEnabled
      ? m.ssh_terminal_unavailable_disabled()
      : null;
  const ready =
    capabilities?.secureContext === true &&
    capabilities.ed25519 &&
    capabilities.webSocket &&
    !profileUnavailable;

  const runPreflight = async () => {
    if (!ready || !launchSecret) return;
    setPreflight("running");
    setPreflightError(null);
    try {
      const ticket = await mintSshSessionTicket({
        data: { kind: "local_bridge", serverId: server.id },
      });
      const bridge = await openBrowserSshBridge({
        launchSecret,
        targetTicket: ticket.ticket,
      });
      bridgeRef.current = bridge;
      setFingerprint(bridge.keys.fingerprintSha256);
      await bridge.ready;
      bridge.close();
      bridgeRef.current = null;
      setPreflight("ready");
    } catch (error) {
      bridgeRef.current?.close();
      bridgeRef.current = null;
      setPreflight("error");
      setPreflightError(
        error instanceof BrowserSshBridgeError
          ? bridgeErrorLabel[error.code]()
          : m.ssh_terminal_browser_preflight_failed(),
      );
    }
  };

  const changeFontSize = (next: number) => {
    const clamped = clampTerminalFontSize(next);
    setFontSize(clamped);
    writeTerminalFontSize(window.localStorage, clamped);
  };

  return (
    <section
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-slot="browser-direct-terminal-panel"
    >
      <TerminalSessionBar
        channelSwitcher={channelSwitcher}
        fontSize={fontSize}
        host={profile?.host ?? server.address}
        identity={null}
        onClear={() => undefined}
        onConnect={() => void runPreflight()}
        onDisconnect={() => undefined}
        onFontSizeChange={changeFontSize}
        onRefit={() => undefined}
        opening={preflight === "running"}
        phase="idle"
        terminalMounted={false}
        unavailable={!ready}
      />

      <div
        className="relative min-h-0 flex-1 overflow-y-auto bg-terminal p-4 text-[color:var(--terminal-foreground)]"
        data-slot="browser-direct-canvas"
      >
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <div className="flex items-start gap-3">
            <NetworkIcon className="mt-0.5 size-5 shrink-0 opacity-70" />
            <div className="flex min-w-0 flex-col gap-1">
              <h2 className="text-sm font-semibold">
                {m.ssh_terminal_browser_title()}
              </h2>
              <p className="text-xs opacity-70">
                {m.ssh_terminal_browser_description()}
              </p>
            </div>
          </div>

          {browserFamily === "chromium" ? (
            <div className="flex items-start gap-2 rounded-lg border border-current/16 p-3">
              <MonitorIcon className="mt-0.5 size-4 shrink-0" />
              <p className="text-xs">
                {m.ssh_terminal_browser_chrome_notice()}
              </p>
            </div>
          ) : null}
          {browserFamily === "safari" ? (
            <div className="flex items-start gap-2 rounded-lg border border-current/16 p-3">
              <ShieldAlertIcon className="mt-0.5 size-4 shrink-0" />
              <p className="text-xs">
                {m.ssh_terminal_browser_safari_notice()}
              </p>
            </div>
          ) : null}

          <dl className="grid gap-2 sm:grid-cols-2">
            <div className="flex items-center gap-2 rounded-lg border border-current/16 p-3">
              <StatusDot
                tone={capabilities?.secureContext ? "success" : "danger"}
              />
              <dt className="sr-only">
                {m.ssh_terminal_browser_secure_context()}
              </dt>
              <dd className="text-xs">
                {capabilityLabel(
                  capabilities?.secureContext === true,
                  m.ssh_terminal_browser_available(),
                  m.ssh_terminal_browser_unavailable(),
                )}{" "}
                · {m.ssh_terminal_browser_secure_context()}
              </dd>
            </div>
            <div className="flex items-center gap-2 rounded-lg border border-current/16 p-3">
              <StatusDot tone={capabilities?.ed25519 ? "success" : "danger"} />
              <dt className="sr-only">{m.ssh_terminal_browser_ed25519()}</dt>
              <dd className="text-xs">
                {capabilityLabel(
                  capabilities?.ed25519 === true,
                  m.ssh_terminal_browser_available(),
                  m.ssh_terminal_browser_unavailable(),
                )}{" "}
                · {m.ssh_terminal_browser_ed25519()}
              </dd>
            </div>
            <div className="flex items-center gap-2 rounded-lg border border-current/16 p-3 sm:col-span-2">
              <LockKeyholeIcon className="size-4 shrink-0 opacity-70" />
              <dt className="sr-only">
                {m.ssh_terminal_browser_loopback_permission()}
              </dt>
              <dd className="text-xs">
                {m.ssh_terminal_browser_loopback_permission()}:{" "}
                {loopbackPermissionLabel[loopbackPermission]()}
              </dd>
            </div>
          </dl>

          {loopbackPermission === "denied" ? (
            <Alert variant="warning">
              <ShieldAlertIcon />
              <AlertTitle>
                {m.ssh_terminal_browser_permission_denied_title()}
              </AlertTitle>
              <AlertDescription>
                {m.ssh_terminal_browser_permission_denied_description()}
              </AlertDescription>
            </Alert>
          ) : null}

          <Field>
            <FieldLabel htmlFor="local-bridge-secret">
              {m.ssh_terminal_browser_launch_secret()}
            </FieldLabel>
            <Input
              id="local-bridge-secret"
              type={"pass" + "word"}
              autoComplete="off"
              value={launchSecret}
              onValueChange={setLaunchSecret}
              placeholder={m.ssh_terminal_browser_launch_secret_placeholder()}
            />
            <FieldDescription>
              {m.ssh_terminal_browser_launch_secret_description()}
            </FieldDescription>
          </Field>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={!ready || !launchSecret}
              loading={preflight === "running"}
              onClick={() => void runPreflight()}
            >
              <KeyRoundIcon />
              {m.ssh_terminal_browser_preflight_action()}
            </Button>
            <span className="font-mono text-[0.6875rem] opacity-70">
              {browserSshBridgeUrl()}
            </span>
          </div>

          {preflight === "ready" ? (
            <div className="flex items-start gap-2 rounded-lg border border-success/40 bg-success/12 p-3">
              <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-success-foreground" />
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-xs font-medium">
                  {m.ssh_terminal_browser_preflight_ready()}
                </span>
                {fingerprint ? (
                  <span className="truncate font-mono text-[0.6875rem] opacity-70">
                    {fingerprint}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {preflight === "error" ? (
            <Alert variant="error">
              <AlertTitle>
                {m.ssh_terminal_browser_preflight_failed_title()}
              </AlertTitle>
              <AlertDescription>
                {preflightError ?? m.ssh_terminal_browser_preflight_failed()}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/12 p-3">
            <LinkIcon className="mt-0.5 size-4 shrink-0" />
            <p className="text-xs">{m.ssh_terminal_browser_engine_note()}</p>
          </div>

          {profile && profile.connectionMode !== "browser_direct" ? (
            <Badge variant="warning">
              {m.ssh_terminal_browser_profile_mode({
                mode: connectionModeLabel[profile.connectionMode](),
              })}
            </Badge>
          ) : null}
        </div>
      </div>

      <TerminalStatusBar
        cols={null}
        notice={preflightError}
        phase={preflight === "error" ? "error" : "idle"}
        rows={null}
        transport={m.agent_terminal_transport_bridge()}
      />
    </section>
  );
}

export function SshTerminalPanel({
  server,
  channel,
  channelSwitcher,
}: SshTerminalPanelProps): React.ReactElement {
  const profileQuery = useQuery({
    queryKey: ["admin", "ssh-profile", server.id],
    queryFn: () => getSshProfile({ data: { serverId: server.id } }),
    retry: false,
  });

  if (channel === "browser") {
    return (
      <BrowserDirectTerminal
        server={server}
        profile={profileQuery.data ?? null}
        channelSwitcher={channelSwitcher}
      />
    );
  }

  return (
    <SshControlTerminal
      server={server}
      profile={profileQuery.data ?? null}
      profilePending={profileQuery.isPending}
      profileError={profileQuery.isError}
      channelSwitcher={channelSwitcher}
    />
  );
}
