import type {
  GostTunnelDTO,
  SaveGostTunnelInput,
} from "@blossom/contracts/gost";
import {
  GOST_CONNECTOR_TYPES,
  GOST_DIALER_TYPES,
  GOST_HANDLER_TYPES,
  GOST_LISTENER_TYPES,
  GOST_NETWORKS,
  GOST_SELECTOR_STRATEGIES,
  GOST_TUNNEL_MODES,
  gostDialerCapability,
  type GostConnectorType,
  type GostDialerType,
  type GostHandlerType,
  type GostListenerType,
  type GostNetwork,
  type GostSelectorStrategy,
  type GostTunnelMode,
} from "@blossom/domain/gost-tunnel";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  KeyRoundIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import { useLockFn } from "@/hooks/use-lock-fn";
import { randomHex } from "@/lib/random";
import {
  gostOperationErrorLabel,
  gostTunnelModeLabel,
  portAllocationSourceLabel,
} from "@/lib/workload-display";
import { m } from "@/paraglide/messages";
import { CERTIFICATES_QUERY_KEY, listCertificates } from "@/query/certificates";
import { GOST_TUNNELS_QUERY_KEY, saveGostTunnel } from "@/query/gost-tunnels";
import {
  getHostRuntimeSummary,
  HOST_RUNTIME_SUMMARY_QUERY_KEY,
} from "@/query/host-workloads";
import { listNodes, NODES_QUERY_KEY } from "@/query/nodes";
import { listServers, SERVERS_QUERY_KEY } from "@/query/servers";

interface DraftEndpoint {
  id?: string;
  name: string;
  managed: boolean;
  serverId: string;
  dialAddress: string;
  dialPort: string;
  listenAddress: string;
  listenPort: string;
  connectorType: GostConnectorType;
  dialerType: GostDialerType;
  wsPath: string;
  tlsServerName: string;
  certificateId: string;
  tlsSecure: boolean;
  authUsername: string;
  authSecret: string;
  hasStoredSecret: boolean;
}

interface DraftHop {
  id?: string;
  name: string;
  selectorStrategy: GostSelectorStrategy;
  maxFails: string;
  failTimeoutSeconds: string;
  endpoints: DraftEndpoint[];
}

function createEmptyEndpoint(index: number): DraftEndpoint {
  return {
    name: `ep-${index}`,
    managed: true,
    serverId: "",
    dialAddress: "",
    dialPort: "18443",
    listenAddress: "::",
    listenPort: "18443",
    connectorType: "relay",
    dialerType: "mwss",
    wsPath: "/gost",
    tlsServerName: "",
    certificateId: "",
    tlsSecure: false,
    authUsername: "relay",
    authSecret: "",
    hasStoredSecret: false,
  };
}

function createEmptyHop(index: number): DraftHop {
  return {
    name: `hop-${index}`,
    selectorStrategy: "round",
    maxFails: "2",
    failTimeoutSeconds: "30",
    endpoints: [createEmptyEndpoint(1)],
  };
}

export interface GostTunnelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tunnel?: GostTunnelDTO | null;
}

export function GostTunnelDialog({
  open,
  onOpenChange,
  tunnel,
}: GostTunnelDialogProps): React.ReactElement {
  const queryClient = useQueryClient();
  const isEdit = Boolean(tunnel);

  const [name, setName] = useState("");
  const [remark, setRemark] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [mode, setMode] = useState<GostTunnelMode>("port_relay");
  const [entryServerId, setEntryServerId] = useState("");
  const [listenAddress, setListenAddress] = useState("::");
  const [listenPort, setListenPort] = useState("10443");
  const [network, setNetwork] = useState<GostNetwork>("both");
  const [handlerType, setHandlerType] = useState<GostHandlerType>("tcp");
  const [listenerType, setListenerType] = useState<GostListenerType>("tcp");
  const [entryAuthUsername, setEntryAuthUsername] = useState("");
  const [entryAuthSecret, setEntryAuthSecret] = useState("");
  const [targetKind, setTargetKind] = useState<"node" | "external">("node");
  const [targetNodeId, setTargetNodeId] = useState("");
  const [targetAddress, setTargetAddress] = useState("");
  const [targetPort, setTargetPort] = useState("443");
  const [exposeInSubscription, setExposeInSubscription] = useState(false);
  const [subscriptionName, setSubscriptionName] = useState("");
  const [hops, setHops] = useState<DraftHop[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const targetKindTouchedRef = useRef(false);

  const { data: servers = [] } = useQuery({
    queryKey: SERVERS_QUERY_KEY,
    queryFn: () => listServers(),
    enabled: open,
  });
  const { data: nodes = [], isSuccess: nodesLoaded } = useQuery({
    queryKey: NODES_QUERY_KEY,
    queryFn: () => listNodes(),
    enabled: open,
  });
  const { data: certificates = [] } = useQuery({
    queryKey: CERTIFICATES_QUERY_KEY,
    queryFn: () => listCertificates(),
    enabled: open,
  });
  const { data: entryRuntime } = useQuery({
    queryKey: [...HOST_RUNTIME_SUMMARY_QUERY_KEY, entryServerId],
    queryFn: () => getHostRuntimeSummary({ data: { serverId: entryServerId } }),
    enabled: open && Boolean(entryServerId),
    staleTime: 10_000,
  });

  useEffect(() => {
    if (!open) return;
    setError(null);
    setName(tunnel?.name ?? "");
    setRemark(tunnel?.remark ?? "");
    setEnabled(tunnel?.enabled ?? true);
    setMode(tunnel?.mode ?? "port_relay");
    setEntryServerId(tunnel?.entryServerId ?? "");
    setListenAddress(tunnel?.listenAddress ?? "::");
    setListenPort(String(tunnel?.listenPort ?? 10443));
    setNetwork(tunnel?.network ?? "both");
    setHandlerType(tunnel?.handlerType ?? "tcp");
    setListenerType(tunnel?.listenerType ?? "tcp");
    setEntryAuthUsername(tunnel?.entryAuthUsername ?? "");
    setEntryAuthSecret("");
    targetKindTouchedRef.current = false;
    setTargetKind(
      tunnel
        ? tunnel.targetNodeId
          ? "node"
          : "external"
        : nodes.length > 0
          ? "node"
          : "external",
    );
    setTargetNodeId(tunnel?.targetNodeId ?? "");
    setTargetAddress(tunnel?.targetAddress ?? "");
    setTargetPort(String(tunnel?.targetPort ?? 443));
    setExposeInSubscription(tunnel?.exposeInSubscription ?? false);
    setSubscriptionName(tunnel?.subscriptionName ?? "");
    setHops(
      tunnel?.hops.map((hop) => ({
        id: hop.id,
        name: hop.name,
        selectorStrategy: hop.selectorStrategy,
        maxFails: String(hop.maxFails),
        failTimeoutSeconds: String(hop.failTimeoutSeconds),
        endpoints: hop.endpoints.map((ep) => ({
          id: ep.id,
          name: ep.name,
          managed: ep.serverId !== null,
          serverId: ep.serverId ?? "",
          dialAddress: ep.dialAddress,
          dialPort: String(ep.dialPort),
          listenAddress: ep.listenAddress,
          listenPort: ep.listenPort ? String(ep.listenPort) : "",
          connectorType: ep.connectorType,
          dialerType: ep.dialerType,
          wsPath: ep.transportOptions.path ?? "",
          tlsServerName: ep.tlsServerName ?? "",
          certificateId: ep.certificateId ?? "",
          tlsSecure: ep.tlsSecure,
          authUsername: ep.authUsername ?? "",
          authSecret: "",
          hasStoredSecret: ep.hasAuthSecret,
        })),
      })) ?? [],
    );
  }, [open, tunnel?.id]);

  useEffect(() => {
    if (!open || tunnel || !nodesLoaded || targetKindTouchedRef.current) return;
    setTargetKind(nodes.length > 0 ? "node" : "external");
  }, [open, tunnel, nodesLoaded, nodes.length]);

  const parsedListenPort = Number(listenPort);
  const entryConflict =
    entryServerId && parsedListenPort > 0
      ? entryRuntime?.portAllocations.find(
          (claim) =>
            claim.port === parsedListenPort &&
            !(
              isEdit &&
              tunnel &&
              claim.source === "gost_service" &&
              claim.ownerId === tunnel.id
            ),
        )
      : undefined;

  const updateHop = (
    hopIndex: number,
    updater: (hop: DraftHop) => DraftHop,
  ) => {
    setHops((prev) =>
      prev.map((hop, idx) => (idx === hopIndex ? updater(hop) : hop)),
    );
  };

  const updateEndpoint = (
    hopIndex: number,
    epIndex: number,
    updater: (ep: DraftEndpoint) => DraftEndpoint,
  ) => {
    updateHop(hopIndex, (hop) => ({
      ...hop,
      endpoints: hop.endpoints.map((ep, idx) =>
        idx === epIndex ? updater(ep) : ep,
      ),
    }));
  };

  const handleSubmit = useLockFn(async () => {
    setError(null);
    if (!name.trim() || !entryServerId || !parsedListenPort) {
      setError(m.admin_tunnels_form_description());
      return;
    }

    const payload: SaveGostTunnelInput = {
      id: tunnel?.id,
      name: name.trim(),
      remark: remark.trim() || null,
      enabled,
      mode,
      entryServerId,
      listenAddress: listenAddress.trim() || "::",
      listenPort: parsedListenPort,
      network,
      handlerType,
      listenerType,
      entryAuthUsername: entryAuthUsername.trim() || null,
      ...(entryAuthSecret.trim()
        ? { entryAuthSecret: entryAuthSecret.trim() }
        : {}),
      targetNodeId:
        mode === "port_relay" && targetKind === "node" && targetNodeId
          ? targetNodeId
          : null,
      targetAddress:
        mode === "port_relay" &&
        targetKind === "external" &&
        targetAddress.trim()
          ? targetAddress.trim()
          : null,
      targetPort:
        mode === "port_relay" && targetKind === "external" && targetPort
          ? Number(targetPort)
          : null,
      exposeInSubscription:
        mode === "port_relay" && targetKind === "node" && exposeInSubscription,
      subscriptionName:
        mode === "port_relay" &&
        targetKind === "node" &&
        exposeInSubscription &&
        subscriptionName.trim()
          ? subscriptionName.trim()
          : null,
      hops: hops.map((hop) => ({
        id: hop.id,
        name: hop.name.trim() || "hop",
        selectorStrategy: hop.selectorStrategy,
        maxFails: Number(hop.maxFails) || 2,
        failTimeoutSeconds: Number(hop.failTimeoutSeconds) || 30,
        endpoints: hop.endpoints.map((ep) => {
          const cap = gostDialerCapability(ep.dialerType);
          return {
            id: ep.id,
            name: ep.name.trim() || "ep",
            serverId: ep.managed && ep.serverId ? ep.serverId : null,
            dialAddress: ep.dialAddress.trim(),
            dialPort: Number(ep.dialPort) || 18443,
            listenAddress: ep.listenAddress.trim() || "::",
            listenPort: ep.managed
              ? Number(ep.listenPort || ep.dialPort) || null
              : null,
            connectorType: ep.connectorType,
            dialerType: ep.dialerType,
            tlsServerName:
              cap.usesTls && ep.tlsServerName.trim()
                ? ep.tlsServerName.trim()
                : null,
            certificateId:
              cap.usesTls && ep.managed && ep.certificateId
                ? ep.certificateId
                : null,
            tlsSecure: ep.tlsSecure,
            transportOptions:
              cap.supportsWebSocketPath && ep.wsPath.trim()
                ? { path: ep.wsPath.trim() }
                : {},
            authUsername: ep.authUsername.trim() || null,
            authSecret: ep.authSecret.trim() || undefined,
          };
        }),
      })),
    };

    setSaving(true);
    try {
      const result = await saveGostTunnel({ data: payload });
      if (!result.ok) {
        setError(gostOperationErrorLabel(result.reason));
        return;
      }

      toastManager.add({
        type: "success",
        title: m.admin_tunnels_toast_saved(),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: GOST_TUNNELS_QUERY_KEY }),
        queryClient.invalidateQueries({
          queryKey: HOST_RUNTIME_SUMMARY_QUERY_KEY,
        }),
      ]);
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            {isEdit
              ? m.admin_tunnels_form_edit_title()
              : m.admin_tunnels_form_create_title()}
          </DialogTitle>
          <DialogDescription>
            {m.admin_tunnels_form_description()}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <form
            id="gost-tunnel-form"
            className="flex flex-col gap-5"
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void handleSubmit();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>{m.admin_tunnels_field_name()}</FieldLabel>
                <Input
                  value={name}
                  onValueChange={setName}
                  placeholder="hk-to-jp-mwss"
                />
              </Field>
              <Field>
                <FieldLabel>{m.admin_tunnels_field_remark()}</FieldLabel>
                <Input value={remark} onValueChange={setRemark} />
              </Field>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel>{m.admin_tunnels_field_mode()}</FieldLabel>
                <Select
                  items={GOST_TUNNEL_MODES.map((value) => ({
                    label: gostTunnelModeLabel(value),
                    value,
                  }))}
                  value={mode}
                  onValueChange={(value) => {
                    if (
                      value === "port_relay" ||
                      value === "standalone_service"
                    ) {
                      setMode(value);
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {GOST_TUNNEL_MODES.map((value) => (
                      <SelectItem key={value} value={value}>
                        {gostTunnelModeLabel(value)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>

              <Field>
                <FieldLabel>{m.admin_tunnels_field_network()}</FieldLabel>
                <Select
                  items={GOST_NETWORKS.map((value) => ({
                    label: value,
                    value,
                  }))}
                  value={network}
                  onValueChange={(value) => {
                    if (value) setNetwork(value as GostNetwork);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {GOST_NETWORKS.map((value) => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>

              <div className="flex items-end pb-1">
                <div className="flex items-center gap-2">
                  <Switch checked={enabled} onCheckedChange={setEnabled} />
                  <Label>{m.admin_tunnels_field_enabled()}</Label>
                </div>
              </div>
            </div>

            <div className="grid gap-3 border-t pt-4 sm:grid-cols-3">
              <Field>
                <FieldLabel>{m.admin_tunnels_field_entry_server()}</FieldLabel>
                <Select
                  items={servers.map((server) => ({
                    label: server.name,
                    value: server.id,
                  }))}
                  value={entryServerId || null}
                  onValueChange={(value) => setEntryServerId(value ?? "")}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {servers.map((server) => (
                      <SelectItem key={server.id} value={server.id}>
                        {server.name} · {server.address}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>

              <Field>
                <FieldLabel>
                  {m.admin_tunnels_field_listen_address()}
                </FieldLabel>
                <Input
                  value={listenAddress}
                  onValueChange={setListenAddress}
                  className="font-mono text-xs"
                />
              </Field>

              <Field>
                <FieldLabel>{m.admin_tunnels_field_listen_port()}</FieldLabel>
                <Input
                  type="number"
                  min={1}
                  max={65535}
                  value={listenPort}
                  onValueChange={setListenPort}
                  className="font-mono text-xs tabular-nums"
                />
                {entryConflict ? (
                  <p
                    role="alert"
                    className="flex items-start gap-1.5 text-xs text-warning-foreground"
                  >
                    <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                      {m.admin_port_conflict_inline({
                        port: String(entryConflict.port),
                        owner: entryConflict.ownerName,
                        kind: portAllocationSourceLabel(entryConflict.source),
                      })}
                    </span>
                  </p>
                ) : null}
              </Field>
            </div>

            {mode === "standalone_service" ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>{m.admin_tunnels_field_handler()}</FieldLabel>
                  <Select
                    items={GOST_HANDLER_TYPES.map((value) => ({
                      label: value,
                      value,
                    }))}
                    value={handlerType}
                    onValueChange={(value) => {
                      if (value) setHandlerType(value as GostHandlerType);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {GOST_HANDLER_TYPES.map((value) => (
                        <SelectItem key={value} value={value}>
                          {value}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel>{m.admin_tunnels_field_listener()}</FieldLabel>
                  <Select
                    items={GOST_LISTENER_TYPES.map((value) => ({
                      label: value,
                      value,
                    }))}
                    value={listenerType}
                    onValueChange={(value) => {
                      if (value) setListenerType(value as GostListenerType);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {GOST_LISTENER_TYPES.map((value) => (
                        <SelectItem key={value} value={value}>
                          {value}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel>
                    {m.admin_tunnels_field_entry_auth_user()}
                  </FieldLabel>
                  <Input
                    value={entryAuthUsername}
                    className="font-mono text-xs"
                    onValueChange={setEntryAuthUsername}
                  />
                </Field>

                <Field>
                  <FieldLabel>
                    {m.admin_tunnels_field_entry_auth_secret()}
                  </FieldLabel>
                  <div className="flex gap-2">
                    <Input
                      type="password"
                      value={entryAuthSecret}
                      minLength={entryAuthSecret ? 8 : undefined}
                      className="font-mono text-xs"
                      placeholder={
                        tunnel?.hasEntryAuthSecret
                          ? m.admin_tunnels_endpoint_auth_keep()
                          : ""
                      }
                      onValueChange={setEntryAuthSecret}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="shrink-0"
                      onClick={() => setEntryAuthSecret(randomHex(16))}
                    >
                      <KeyRoundIcon />
                      {m.admin_tunnels_endpoint_generate_secret()}
                    </Button>
                  </div>
                </Field>
              </div>
            ) : null}

            <div className="flex flex-col gap-3 border-t pt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold">
                  {m.admin_tunnels_hops_section()}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    setHops((prev) => [
                      ...prev,
                      createEmptyHop(prev.length + 1),
                    ])
                  }
                >
                  <PlusIcon />
                  {m.admin_tunnels_hops_add()}
                </Button>
              </div>

              {hops.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {m.admin_tunnels_hops_empty()}
                </p>
              ) : (
                hops.map((hop, hopIndex) => (
                  <div
                    key={hop.id ?? `hop-${hopIndex}`}
                    className="flex flex-col gap-3 rounded-lg border p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold">
                        {m.admin_tunnels_hop_title({
                          index: String(hopIndex + 1),
                        })}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() =>
                            updateHop(hopIndex, (current) => ({
                              ...current,
                              endpoints: [
                                ...current.endpoints,
                                createEmptyEndpoint(
                                  current.endpoints.length + 1,
                                ),
                              ],
                            }))
                          }
                        >
                          <PlusIcon />
                          {m.admin_tunnels_endpoint_add()}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="text-destructive-foreground"
                          onClick={() =>
                            setHops((prev) =>
                              prev.filter((_, idx) => idx !== hopIndex),
                            )
                          }
                        >
                          <Trash2Icon />
                          {m.admin_tunnels_hop_remove()}
                        </Button>
                      </div>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field>
                        <FieldLabel>{m.admin_tunnels_hop_name()}</FieldLabel>
                        <Input
                          value={hop.name}
                          onValueChange={(value) =>
                            updateHop(hopIndex, (current) => ({
                              ...current,
                              name: value,
                            }))
                          }
                        />
                      </Field>
                      <Field>
                        <FieldLabel>
                          {m.admin_tunnels_hop_strategy()}
                        </FieldLabel>
                        <Select
                          items={GOST_SELECTOR_STRATEGIES.map((value) => ({
                            label: value,
                            value,
                          }))}
                          value={hop.selectorStrategy}
                          onValueChange={(value) => {
                            if (value) {
                              updateHop(hopIndex, (current) => ({
                                ...current,
                                selectorStrategy: value as GostSelectorStrategy,
                              }));
                            }
                          }}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            {GOST_SELECTOR_STRATEGIES.map((value) => (
                              <SelectItem key={value} value={value}>
                                {value}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </Field>
                    </div>

                    {hop.endpoints.map((ep, epIndex) => {
                      const cap = gostDialerCapability(ep.dialerType);
                      return (
                        <div
                          key={ep.id ?? `ep-${hopIndex}-${epIndex}`}
                          className="flex flex-col gap-3 border-t pt-3"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <Switch
                                checked={ep.managed}
                                onCheckedChange={(checked) =>
                                  updateEndpoint(hopIndex, epIndex, (curr) => ({
                                    ...curr,
                                    managed: checked,
                                  }))
                                }
                              />
                              <Label className="text-xs">
                                {ep.managed
                                  ? m.admin_tunnels_endpoint_managed()
                                  : m.admin_tunnels_endpoint_external()}
                              </Label>
                            </div>
                            {hop.endpoints.length > 1 ? (
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={m.admin_tunnels_hop_remove()}
                                onClick={() =>
                                  updateHop(hopIndex, (curr) => ({
                                    ...curr,
                                    endpoints: curr.endpoints.filter(
                                      (_, idx) => idx !== epIndex,
                                    ),
                                  }))
                                }
                              >
                                <Trash2Icon />
                              </Button>
                            ) : null}
                          </div>

                          <div className="grid gap-3 sm:grid-cols-3">
                            {ep.managed ? (
                              <Field>
                                <FieldLabel>
                                  {m.admin_tunnels_endpoint_server()}
                                </FieldLabel>
                                <Select
                                  items={servers.map((server) => ({
                                    label: server.name,
                                    value: server.id,
                                  }))}
                                  value={ep.serverId || null}
                                  onValueChange={(value) => {
                                    const nextId = value ?? "";
                                    const picked = servers.find(
                                      (server) => server.id === nextId,
                                    );
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        serverId: nextId,
                                        dialAddress:
                                          picked?.address ?? curr.dialAddress,
                                      }),
                                    );
                                  }}
                                >
                                  <SelectTrigger>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectPopup>
                                    {servers.map((server) => (
                                      <SelectItem
                                        key={server.id}
                                        value={server.id}
                                      >
                                        {server.name} · {server.address}
                                      </SelectItem>
                                    ))}
                                  </SelectPopup>
                                </Select>
                              </Field>
                            ) : null}

                            <Field>
                              <FieldLabel>
                                {m.admin_tunnels_endpoint_dial_address()}
                              </FieldLabel>
                              <Input
                                value={ep.dialAddress}
                                className="font-mono text-xs"
                                onValueChange={(value) =>
                                  updateEndpoint(hopIndex, epIndex, (curr) => ({
                                    ...curr,
                                    dialAddress: value,
                                  }))
                                }
                              />
                            </Field>

                            <Field>
                              <FieldLabel>
                                {m.admin_tunnels_endpoint_dial_port()}
                              </FieldLabel>
                              <Input
                                type="number"
                                min={1}
                                max={65535}
                                value={ep.dialPort}
                                className="font-mono text-xs tabular-nums"
                                onValueChange={(value) =>
                                  updateEndpoint(hopIndex, epIndex, (curr) => ({
                                    ...curr,
                                    dialPort: value,
                                    listenPort:
                                      curr.managed &&
                                      curr.listenPort === curr.dialPort
                                        ? value
                                        : curr.listenPort,
                                  }))
                                }
                              />
                            </Field>

                            {ep.managed ? (
                              <Field>
                                <FieldLabel>
                                  {m.admin_tunnels_endpoint_listen_port()}
                                </FieldLabel>
                                <Input
                                  type="number"
                                  min={1}
                                  max={65535}
                                  value={ep.listenPort}
                                  className="font-mono text-xs tabular-nums"
                                  onValueChange={(value) =>
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        listenPort: value,
                                      }),
                                    )
                                  }
                                />
                              </Field>
                            ) : null}

                            <Field>
                              <FieldLabel>
                                {m.admin_tunnels_endpoint_connector()}
                              </FieldLabel>
                              <Select
                                items={GOST_CONNECTOR_TYPES.map((value) => ({
                                  label: value,
                                  value,
                                }))}
                                value={ep.connectorType}
                                onValueChange={(value) => {
                                  if (value) {
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        connectorType:
                                          value as GostConnectorType,
                                      }),
                                    );
                                  }
                                }}
                              >
                                <SelectTrigger>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectPopup>
                                  {GOST_CONNECTOR_TYPES.map((value) => (
                                    <SelectItem key={value} value={value}>
                                      {value}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            </Field>

                            <Field>
                              <FieldLabel>
                                {m.admin_tunnels_endpoint_dialer()}
                              </FieldLabel>
                              <Select
                                items={GOST_DIALER_TYPES.map((value) => ({
                                  label: value,
                                  value,
                                }))}
                                value={ep.dialerType}
                                onValueChange={(value) => {
                                  if (value) {
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        dialerType: value as GostDialerType,
                                      }),
                                    );
                                  }
                                }}
                              >
                                <SelectTrigger>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectPopup>
                                  {GOST_DIALER_TYPES.map((value) => (
                                    <SelectItem key={value} value={value}>
                                      {value}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            </Field>

                            {cap.supportsWebSocketPath ? (
                              <Field>
                                <FieldLabel>
                                  {m.admin_tunnels_endpoint_ws_path()}
                                </FieldLabel>
                                <Input
                                  value={ep.wsPath}
                                  placeholder="/gost"
                                  className="font-mono text-xs"
                                  onValueChange={(value) =>
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        wsPath: value,
                                      }),
                                    )
                                  }
                                />
                              </Field>
                            ) : null}

                            {cap.usesTls ? (
                              <Field>
                                <FieldLabel>
                                  {m.admin_tunnels_endpoint_sni()}
                                </FieldLabel>
                                <Input
                                  value={ep.tlsServerName}
                                  className="font-mono text-xs"
                                  onValueChange={(value) =>
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        tlsServerName: value,
                                      }),
                                    )
                                  }
                                />
                              </Field>
                            ) : null}

                            {cap.usesTls && ep.managed ? (
                              <Field>
                                <FieldLabel>
                                  {m.admin_tunnels_endpoint_cert()}
                                </FieldLabel>
                                <Select
                                  items={[
                                    {
                                      label:
                                        m.admin_tunnels_endpoint_cert_auto(),
                                      value: "",
                                    },
                                    ...certificates.map((cert) => ({
                                      label: cert.name,
                                      value: cert.id,
                                    })),
                                  ]}
                                  value={ep.certificateId}
                                  onValueChange={(value) =>
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        certificateId: value ?? "",
                                      }),
                                    )
                                  }
                                >
                                  <SelectTrigger>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectPopup>
                                    <SelectItem value="">
                                      {m.admin_tunnels_endpoint_cert_auto()}
                                    </SelectItem>
                                    {certificates.map((cert) => (
                                      <SelectItem key={cert.id} value={cert.id}>
                                        {cert.name}
                                      </SelectItem>
                                    ))}
                                  </SelectPopup>
                                </Select>
                              </Field>
                            ) : null}

                            <Field>
                              <FieldLabel>
                                {m.admin_tunnels_endpoint_auth_user()}
                              </FieldLabel>
                              <Input
                                value={ep.authUsername}
                                className="font-mono text-xs"
                                onValueChange={(value) =>
                                  updateEndpoint(hopIndex, epIndex, (curr) => ({
                                    ...curr,
                                    authUsername: value,
                                  }))
                                }
                              />
                            </Field>

                            <Field className="sm:col-span-2">
                              <FieldLabel>
                                {m.admin_tunnels_endpoint_auth_secret()}
                              </FieldLabel>
                              <div className="flex gap-2">
                                <Input
                                  type="password"
                                  value={ep.authSecret}
                                  minLength={ep.authSecret ? 8 : undefined}
                                  className="font-mono text-xs"
                                  placeholder={
                                    ep.hasStoredSecret
                                      ? m.admin_tunnels_endpoint_auth_keep()
                                      : undefined
                                  }
                                  onValueChange={(value) =>
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        authSecret: value,
                                      }),
                                    )
                                  }
                                />
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  className="shrink-0"
                                  onClick={() =>
                                    updateEndpoint(
                                      hopIndex,
                                      epIndex,
                                      (curr) => ({
                                        ...curr,
                                        authSecret: randomHex(16),
                                      }),
                                    )
                                  }
                                >
                                  <KeyRoundIcon />
                                  {m.admin_tunnels_endpoint_generate_secret()}
                                </Button>
                              </div>
                            </Field>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            {mode === "port_relay" ? (
              <div className="flex flex-col gap-3 border-t pt-4">
                <Field>
                  <FieldLabel>{m.admin_tunnels_field_target_kind()}</FieldLabel>
                  <Select
                    items={[
                      {
                        label: m.admin_tunnels_target_kind_node(),
                        value: "node",
                      },
                      {
                        label: m.admin_tunnels_target_kind_external(),
                        value: "external",
                      },
                    ]}
                    value={targetKind}
                    onValueChange={(value) => {
                      targetKindTouchedRef.current = true;
                      setTargetKind(value === "external" ? "external" : "node");
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="node">
                        {m.admin_tunnels_target_kind_node()}
                      </SelectItem>
                      <SelectItem value="external">
                        {m.admin_tunnels_target_kind_external()}
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </Field>

                {targetKind === "node" ? (
                  <div className="flex flex-col gap-3">
                    <Field>
                      <FieldLabel>
                        {m.admin_tunnels_field_target_node()}
                      </FieldLabel>
                      <Select
                        items={nodes.map((node) => ({
                          label: `${node.name} · ${node.protocol} (:${node.listenPort})`,
                          value: node.id,
                        }))}
                        value={targetNodeId || null}
                        onValueChange={(value) => setTargetNodeId(value ?? "")}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          {nodes.map((node) => (
                            <SelectItem key={node.id} value={node.id}>
                              {node.name} · {node.protocol} (:{node.listenPort})
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </Field>

                    <div className="flex items-start justify-between gap-4">
                      <div className="flex flex-col gap-0.5">
                        <Label htmlFor="gost-expose-sub">
                          {m.admin_tunnels_field_expose_sub()}
                        </Label>
                        <p className="text-xs text-muted-foreground">
                          {m.admin_tunnels_field_expose_sub_hint()}
                        </p>
                      </div>
                      <Switch
                        id="gost-expose-sub"
                        checked={exposeInSubscription}
                        onCheckedChange={setExposeInSubscription}
                      />
                    </div>

                    {exposeInSubscription ? (
                      <Field>
                        <FieldLabel>
                          {m.admin_tunnels_field_sub_name()}
                        </FieldLabel>
                        <Input
                          value={subscriptionName}
                          onValueChange={setSubscriptionName}
                        />
                        <FieldDescription>
                          {m.admin_tunnels_field_expose_sub_hint()}
                        </FieldDescription>
                      </Field>
                    ) : null}
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field>
                      <FieldLabel>
                        {m.admin_tunnels_field_target_address()}
                      </FieldLabel>
                      <Input
                        value={targetAddress}
                        className="font-mono text-xs"
                        onValueChange={setTargetAddress}
                      />
                    </Field>
                    <Field>
                      <FieldLabel>
                        {m.admin_tunnels_field_target_port()}
                      </FieldLabel>
                      <Input
                        type="number"
                        min={1}
                        max={65535}
                        value={targetPort}
                        className="font-mono text-xs tabular-nums"
                        onValueChange={setTargetPort}
                      />
                    </Field>
                  </div>
                )}
              </div>
            ) : null}

            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>

        <DialogFooter variant="bare">
          <DialogClose render={<Button variant="outline" disabled={saving} />}>
            {m.admin_tunnels_form_cancel()}
          </DialogClose>
          <Button type="submit" form="gost-tunnel-form" loading={saving}>
            {m.admin_tunnels_form_save()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
