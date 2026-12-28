import { isAgentReachable } from "@blossom/domain/agent-status";
import { isCertificateCurrentlyUsable } from "@blossom/domain/certificate-domain";
import { useStore } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeftIcon, TriangleAlertIcon } from "lucide-react";
import type React from "react";
import { useEffect } from "react";

import {
  PageContent,
  PageHeader,
  PageHeaderActions,
  PageHeaderTitle,
} from "@/components/app-shell/page-header";
import { FormSkeleton } from "@/components/app-shell/skeletons";
import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { objectShape, unwrap } from "@/components/schema-form/introspect";
import { SchemaField } from "@/components/schema-form/schema-field";
import { schemaSections } from "@/components/schema-form/schema-form";
import { Button } from "@/components/ui/button";
import { Card, CardPanel } from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "@/components/ui/number-field";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import {
  classifyNodeCertificateUsage,
  describeNodeCertificateDeployment,
  summarizeCertificateChoices,
} from "@/lib/node-certificate-context";
import { resolveCreateServerId } from "@/lib/server-node-context";
import { BLOSSOM_VLESS_FLOW_SETTING_KEY } from "@/lib/singbox-crypto-helpers";
import { portAllocationSourceLabel } from "@/lib/workload-display";
import {
  isNodeRealityEnabled,
  isNodeTlsEnabled,
  MANAGED_CERTIFICATE_TLS_FIELDS,
  NODE_PROTOCOLS,
  type NodeProtocol,
  protocolSupportsTls,
  settingsSchemaFor,
} from "@/orpc/proxy/sing-box-registry";
import { m } from "@/paraglide/messages";
import { CERTIFICATES_QUERY_KEY, listCertificates } from "@/query/certificates";
import {
  getHostRuntimeSummary,
  HOST_RUNTIME_SUMMARY_QUERY_KEY,
} from "@/query/host-workloads";
import type { NodeDetail } from "@/query/nodes";
import { listServers, SERVERS_QUERY_KEY } from "@/query/servers";

import { NodeCertificateGuidance } from "./node-certificate-guidance";
import { settingsDefaults, useNodeFormController } from "./use-node-form";

const SERVERS_LIST = "/admin/servers" as const;
const SERVERS_NEW = "/admin/servers/new" as const;

export interface NodeFormPageProps {
  /** Present when editing; absent for the create page. */
  node?: NodeDetail;
  /**
   * Server named by the link that opened the create page. It is only a
   * starting point: an explicit selection in the form always wins, and a
   * server that no longer exists is reported instead of replaced.
   */
  requestedServerId?: string;
}

export function NodeFormPage({
  node,
  requestedServerId,
}: NodeFormPageProps): React.ReactElement {
  const navigate = useNavigate();
  const isEdit = Boolean(node);

  const {
    data: servers,
    isPending: isServersPending,
    isError: isServersError,
    refetch: refetchServers,
  } = useQuery({
    queryKey: SERVERS_QUERY_KEY,
    queryFn: () => listServers(),
  });
  const {
    data: certificates,
    isFetching: isCertificatesFetching,
    refetch: refetchCertificates,
  } = useQuery({
    queryKey: CERTIFICATES_QUERY_KEY,
    queryFn: () => listCertificates(),
  });

  const serverOptions = servers ?? [];
  // Only a server that still exists counts as list context; it keeps the way
  // back on that server's node list.
  const returnServerId = node?.serverId ?? requestedServerId;
  const renderReturnLink = () =>
    returnServerId ? (
      <Link
        to="/admin/servers/$serverId/inbounds"
        params={{ serverId: returnServerId }}
      />
    ) : (
      <Link to={SERVERS_LIST} />
    );

  const formController = useNodeFormController({
    node,
    onSuccess: (values) =>
      void navigate({
        to: "/admin/servers/$serverId/inbounds",
        params: { serverId: values.serverId },
      }),
  });
  const { form } = formController;
  const selectedServerId = useStore(
    form.store,
    (state) => state.values.serverId,
  );

  const { data: runtimeSummary } = useQuery({
    queryKey: [...HOST_RUNTIME_SUMMARY_QUERY_KEY, selectedServerId],
    queryFn: () =>
      getHostRuntimeSummary({ data: { serverId: selectedServerId } }),
    enabled: Boolean(selectedServerId),
    staleTime: 15_000,
  });

  // Certificate selection is open to every currently usable/issued certificate
  // — the server no longer has to pre-authorize bindings. Selecting one is the
  // one-time "bind and use" operation: the control plane enables the deployment
  // row on save.
  const { usable: usableCertificates, unusableCount } =
    summarizeCertificateChoices(certificates ?? [], (certificate) =>
      isCertificateCurrentlyUsable(
        {
          activeMaterialVersion: certificate.activeMaterialVersion,
          notBefore: certificate.notBefore,
          notAfter: certificate.notAfter,
        },
        certificate.activeMaterialVersion !== null,
      ),
    );

  // Heartbeat recency only: it says whether the agent is still reporting, not
  // that clients can connect.
  const agentReachableFor = (serverId: string): boolean | undefined => {
    const owner = serverOptions.find((item) => item.id === serverId);
    return owner ? isAgentReachable(owner) : undefined;
  };

  // The form is created before the server query necessarily resolves. Once it
  // does, start a new node on the linked server (or the first one without a
  // link), without mutating form state during render. A server the admin
  // already chose is never replaced.
  useEffect(() => {
    if (isEdit || !servers) {
      return;
    }
    const current = form.store.state.values.serverId;
    const { serverId } = resolveCreateServerId({
      requestedServerId,
      currentServerId: current,
      servers,
    });
    if (serverId !== current) {
      form.setFieldValue("serverId", serverId);
    }
  }, [servers, requestedServerId, form, isEdit]);

  if (isServersPending) {
    return (
      <WorkspaceViewport scrollId="server-inbounds-form-loading">
        <PageContent>
          <FormSkeleton fields={6} />
        </PageContent>
      </WorkspaceViewport>
    );
  }

  // A failed server list is not "no servers": say so instead of offering to
  // create one.
  if (isServersError && !servers) {
    return (
      <WorkspaceViewport scrollId="server-inbounds-form-error">
        <PageContent>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {m.admin_proxies_nodes_form_servers_error_title()}
              </EmptyTitle>
              <EmptyDescription>
                {m.admin_proxies_nodes_form_servers_error_description()}
              </EmptyDescription>
            </EmptyHeader>
            <Button onClick={() => void refetchServers()}>
              {m.admin_proxies_nodes_form_servers_error_action()}
            </Button>
          </Empty>
        </PageContent>
      </WorkspaceViewport>
    );
  }

  // No servers → cannot create a node; show an explicit CTA and disable save
  // so the user never has to read a generic backend FK error.
  if (!isEdit && serverOptions.length === 0) {
    return (
      <WorkspaceViewport
        scrollId={`server-${requestedServerId ?? "new"}-inbounds-form`}
      >
        <PageHeader>
          <Button
            variant="ghost"
            size="icon"
            aria-label={m.admin_proxies_nodes_form_back()}
            render={renderReturnLink()}
          >
            <ArrowLeftIcon />
          </Button>
          <PageHeaderTitle>
            {m.admin_proxies_nodes_form_create_title()}
          </PageHeaderTitle>
        </PageHeader>
        <PageContent>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {m.admin_proxies_nodes_form_no_server_title()}
              </EmptyTitle>
              <EmptyDescription>
                {m.admin_proxies_nodes_form_no_server_description()}
              </EmptyDescription>
              {requestedServerId ? (
                <EmptyDescription className="text-destructive">
                  {m.admin_proxies_nodes_form_server_missing()}
                </EmptyDescription>
              ) : null}
            </EmptyHeader>
            <Button render={<Link to={SERVERS_NEW} />}>
              {m.admin_proxies_nodes_form_no_server_action()}
            </Button>
          </Empty>
        </PageContent>
      </WorkspaceViewport>
    );
  }

  return (
    <WorkspaceViewport
      scrollId={`server-${returnServerId ?? "new"}-inbounds-form`}
    >
      <PageHeader>
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="icon"
            aria-label={m.admin_proxies_nodes_form_back()}
            render={renderReturnLink()}
          >
            <ArrowLeftIcon />
          </Button>
          <PageHeaderTitle>
            {isEdit
              ? m.admin_proxies_nodes_form_edit_title()
              : m.admin_proxies_nodes_form_create_title()}
          </PageHeaderTitle>
        </div>
        <PageHeaderActions>
          <Button variant="ghost" render={renderReturnLink()}>
            {m.admin_proxies_nodes_form_cancel()}
          </Button>
          <form.Subscribe
            selector={(s) => ({
              isSubmitting: s.isSubmitting,
              serverId: s.values.serverId,
            })}
          >
            {({ isSubmitting, serverId }) => (
              <Button
                type="submit"
                form="node-form"
                disabled={!serverId}
                loading={isSubmitting}
              >
                {m.admin_proxies_nodes_form_save()}
              </Button>
            )}
          </form.Subscribe>
        </PageHeaderActions>
      </PageHeader>

      <PageContent width="form">
        <form
          id="node-form"
          className="w-full"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void form.handleSubmit();
          }}
        >
          {/* One tab strip: the hand-written node metadata, then a tab per settings
              section (Basic settings, Tls, Multiplex…) derived from the protocol's
              sing-box schema. Subscribing to `protocol` keeps that set in sync. */}
          <form.Subscribe selector={(s) => ({ protocol: s.values.protocol })}>
            {({ protocol }) => {
              // Raw X.509 material and `server_name` are never exposed as schema
              // fields: the certificate service and the explicit SNI field own them.
              const hiddenTlsFields = new Set(
                MANAGED_CERTIFICATE_TLS_FIELDS.map(
                  (key) => `settings.tls.${key}`,
                ),
              );
              const sections = schemaSections(
                form,
                settingsSchemaFor(protocol),
                "settings",
                hiddenTlsFields,
              );
              // The TLS panel renders its own `enabled` switch (the dependency
              // gate), so the advanced node omits it too.
              const advancedHiddenFields = new Set([
                ...hiddenTlsFields,
                "settings.tls.enabled",
              ]);
              const advancedSections = schemaSections(
                form,
                settingsSchemaFor(protocol),
                "settings",
                advancedHiddenFields,
              );
              const tlsShape =
                objectShape(
                  unwrap(settingsSchemaFor(protocol).shape.tls).inner,
                ) ?? {};
              return (
                <Tabs defaultValue="meta" className="w-full gap-6">
                  <TabsList className="flex-wrap justify-start">
                    <TabsTab value="meta" className="grow-0">
                      {m.admin_proxies_nodes_form_meta()}
                    </TabsTab>
                    {sections.map((s) => (
                      <TabsTab key={s.id} value={s.id} className="grow-0">
                        {s.label}
                      </TabsTab>
                    ))}
                  </TabsList>

                  {/* Node metadata (hand-written; not part of the sing-box inbound). */}
                  <TabsPanel value="meta" keepMounted>
                    <Card>
                      <CardPanel className="flex flex-col gap-4">
                        <form.Field name="name">
                          {(field) => (
                            <Field>
                              <FieldLabel>
                                {m.admin_proxies_nodes_field_name()}
                              </FieldLabel>
                              <Input
                                value={field.state.value}
                                onValueChange={(v) => field.handleChange(v)}
                                onBlur={field.handleBlur}
                                placeholder="us-west-01"
                              />
                            </Field>
                          )}
                        </form.Field>

                        <form.Field name="remark">
                          {(field) => (
                            <Field>
                              <FieldLabel>
                                {m.admin_proxies_nodes_field_remark()}
                              </FieldLabel>
                              <Input
                                value={field.state.value}
                                onValueChange={(v) => field.handleChange(v)}
                                onBlur={field.handleBlur}
                              />
                            </Field>
                          )}
                        </form.Field>

                        <form.Field name="serverId">
                          {(field) => (
                            <Field>
                              <FieldLabel>
                                {m.admin_proxies_nodes_field_server()}
                              </FieldLabel>
                              <Select
                                items={serverOptions.map((s) => ({
                                  label: s.name,
                                  value: s.id,
                                }))}
                                value={field.state.value || null}
                                onValueChange={(v) => {
                                  const nextServerId = v ?? "";
                                  if (nextServerId !== field.state.value) {
                                    form.setFieldValue("certificateId", "");
                                    form.setFieldValue("tlsServerName", "");
                                  }
                                  field.handleChange(nextServerId);
                                }}
                              >
                                <SelectTrigger>
                                  <SelectValue
                                    placeholder={m.admin_proxies_nodes_field_server_placeholder()}
                                  />
                                </SelectTrigger>
                                <SelectPopup>
                                  {serverOptions.length === 0 ? (
                                    <div className="px-3 py-2 text-xs text-muted-foreground">
                                      {m.admin_proxies_nodes_field_server_empty()}
                                    </div>
                                  ) : (
                                    serverOptions.map((s) => (
                                      <SelectItem key={s.id} value={s.id}>
                                        <div className="flex flex-col">
                                          <span>{s.name}</span>
                                          <span className="font-mono text-xs text-muted-foreground">
                                            {s.address}
                                          </span>
                                        </div>
                                      </SelectItem>
                                    ))
                                  )}
                                </SelectPopup>
                              </Select>
                              {!isEdit &&
                              resolveCreateServerId({
                                requestedServerId,
                                currentServerId: field.state.value,
                                servers: serverOptions,
                              }).notice === "requested_missing" ? (
                                <p className="text-xs text-destructive">
                                  {m.admin_proxies_nodes_form_server_missing()}
                                </p>
                              ) : null}
                            </Field>
                          )}
                        </form.Field>

                        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
                          <form.Field name="address">
                            {(field) => (
                              <Field>
                                <FieldLabel>
                                  {m.admin_proxies_nodes_field_address()}
                                </FieldLabel>
                                <Input
                                  value={field.state.value}
                                  onValueChange={(v) =>
                                    field.handleChange(v ?? "")
                                  }
                                  onBlur={field.handleBlur}
                                  placeholder={m.admin_proxies_nodes_field_address_placeholder()}
                                />
                                <p className="text-xs text-muted-foreground">
                                  {m.admin_proxies_nodes_field_address_helper()}
                                </p>
                              </Field>
                            )}
                          </form.Field>

                          <form.Field name="listenPort">
                            {(field) => {
                              const portNumber = Number(field.state.value);
                              const conflict =
                                portNumber > 0
                                  ? runtimeSummary?.portAllocations.find(
                                      (claim) =>
                                        claim.port === portNumber &&
                                        !(
                                          isEdit &&
                                          node &&
                                          claim.source ===
                                            "subscriber_inbound" &&
                                          claim.ownerId === node.id
                                        ),
                                    )
                                  : undefined;
                              return (
                                <Field>
                                  <FieldLabel>
                                    {m.admin_proxies_nodes_field_port()}
                                  </FieldLabel>
                                  <NumberField
                                    min={1}
                                    max={65535}
                                    value={field.state.value || null}
                                    onValueChange={(v) =>
                                      field.handleChange(v ?? 0)
                                    }
                                  >
                                    <NumberFieldGroup>
                                      <NumberFieldDecrement />
                                      <NumberFieldInput
                                        onBlur={field.handleBlur}
                                      />
                                      <NumberFieldIncrement />
                                    </NumberFieldGroup>
                                  </NumberField>
                                  {conflict ? (
                                    <p
                                      role="alert"
                                      data-slot="node-port-conflict-warning"
                                      className="flex items-start gap-1.5 text-xs text-warning-foreground"
                                    >
                                      <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                                      <span>
                                        {m.admin_port_conflict_inline({
                                          port: String(conflict.port),
                                          owner: conflict.ownerName,
                                          kind: portAllocationSourceLabel(
                                            conflict.source,
                                          ),
                                        })}
                                      </span>
                                    </p>
                                  ) : null}
                                </Field>
                              );
                            }}
                          </form.Field>
                        </div>

                        <form.Field name="tags">
                          {(field) => (
                            <Field>
                              <FieldLabel>
                                {m.admin_proxies_nodes_field_tags()}
                              </FieldLabel>
                              <Input
                                value={field.state.value}
                                onValueChange={(v) => field.handleChange(v)}
                                onBlur={field.handleBlur}
                                placeholder="premium, us"
                              />
                            </Field>
                          )}
                        </form.Field>

                        {/* Protocol select — switching resets settings to that protocol's defaults. */}
                        <form.Field name="protocol">
                          {(field) => (
                            <Field>
                              <FieldLabel>
                                {m.admin_proxies_nodes_field_protocol()}
                              </FieldLabel>
                              <Select
                                items={NODE_PROTOCOLS.map((p) => ({
                                  label: p,
                                  value: p,
                                }))}
                                value={field.state.value}
                                onValueChange={(v) => {
                                  if (!v) {
                                    return;
                                  }
                                  const next = v as NodeProtocol;
                                  field.handleChange(next);
                                  form.setFieldValue(
                                    "settings",
                                    settingsDefaults(next),
                                  );
                                  form.setFieldValue("certificateId", "");
                                  form.setFieldValue("tlsServerName", "");
                                }}
                              >
                                <SelectTrigger>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectPopup>
                                  {NODE_PROTOCOLS.map((p) => (
                                    <SelectItem key={p} value={p}>
                                      {p}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                              {!protocolSupportsTls(field.state.value) ? (
                                <p className="text-xs text-muted-foreground">
                                  {m.admin_proxies_nodes_tls_protocol_help()}
                                </p>
                              ) : null}
                            </Field>
                          )}
                        </form.Field>

                        {protocol === "vless" ? (
                          <form.Field
                            name={`settings.${BLOSSOM_VLESS_FLOW_SETTING_KEY}`}
                          >
                            {(field) => {
                              const currentFlow =
                                typeof field.state.value === "string"
                                  ? field.state.value
                                  : "";
                              const flowItems = [
                                {
                                  label: m.admin_node_vless_flow_none(),
                                  value: "",
                                },
                                {
                                  label: m.admin_node_vless_flow_vision(),
                                  value: "xtls-rprx-vision",
                                },
                              ];
                              return (
                                <Field>
                                  <FieldLabel>
                                    {m.admin_node_vless_flow_label()}
                                  </FieldLabel>
                                  <Select
                                    items={flowItems}
                                    value={currentFlow}
                                    onValueChange={(v) =>
                                      field.handleChange(
                                        v ? "xtls-rprx-vision" : undefined,
                                      )
                                    }
                                  >
                                    <SelectTrigger>
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectPopup>
                                      {flowItems.map((item) => (
                                        <SelectItem
                                          key={item.value || "none"}
                                          value={item.value}
                                        >
                                          {item.label}
                                        </SelectItem>
                                      ))}
                                    </SelectPopup>
                                  </Select>
                                  <FieldDescription>
                                    {m.admin_node_vless_flow_hint()}
                                  </FieldDescription>
                                </Field>
                              );
                            }}
                          </form.Field>
                        ) : null}

                        <form.Field name="enabled">
                          {(field) => (
                            <div className="flex items-center gap-3">
                              <Switch
                                checked={field.state.value}
                                onCheckedChange={(v) => field.handleChange(v)}
                              />
                              <Label>
                                {m.admin_proxies_nodes_field_enabled()}
                              </Label>
                            </div>
                          )}
                        </form.Field>
                      </CardPanel>
                    </Card>
                  </TabsPanel>

                  {/* Protocol settings — one tab per section of the sing-box schema. */}
                  {sections.map((s) => (
                    <TabsPanel key={s.id} value={s.id} keepMounted>
                      <Card>
                        <CardPanel className="flex flex-col gap-4">
                          {s.id === "settings.tls" ? (
                            <form.Subscribe
                              selector={(state) => ({
                                settings: state.values.settings,
                                certificateId: state.values.certificateId,
                                serverId: state.values.serverId,
                              })}
                            >
                              {({ settings, certificateId, serverId }) => {
                                const tlsEnabled = isNodeTlsEnabled(settings);
                                const realityEnabled =
                                  isNodeRealityEnabled(settings);
                                const usage = classifyNodeCertificateUsage({
                                  protocolSupportsTls:
                                    protocolSupportsTls(protocol),
                                  tlsEnabled,
                                  realityEnabled,
                                  certificateId,
                                });
                                const deployment =
                                  describeNodeCertificateDeployment({
                                    selectedCertificateId: certificateId,
                                    selectedServerId: serverId,
                                    saved: node,
                                    binding: certificates
                                      ?.find(
                                        (item) => item.id === certificateId,
                                      )
                                      ?.servers.find(
                                        (binding) =>
                                          binding.serverId === serverId,
                                      )?.deploymentStatus,
                                    agentReachable: agentReachableFor(serverId),
                                  });
                                const advancedNode = advancedSections.find(
                                  (section) => section.id === s.id,
                                )?.node;
                                return (
                                  <div className="space-y-4">
                                    {/* Step 1: enable TLS first. */}
                                    {tlsShape.enabled ? (
                                      <SchemaField
                                        form={form}
                                        name="settings.tls.enabled"
                                        schema={tlsShape.enabled}
                                        labelKey="enabled"
                                      />
                                    ) : null}
                                    {/* Step 2: optionally select a managed
                                    certificate and its SNI. Selecting one is the
                                    one-time bind-and-use operation; Reality is
                                    mutually exclusive with X.509. */}
                                    {tlsEnabled && !realityEnabled ? (
                                      <div className="grid gap-3 border-t pt-3 sm:grid-cols-2">
                                        <form.Field name="certificateId">
                                          {(field) => (
                                            <Field>
                                              <FieldLabel>
                                                {m.admin_proxies_nodes_field_certificate()}
                                              </FieldLabel>
                                              <Select
                                                items={[
                                                  {
                                                    label:
                                                      m.admin_proxies_nodes_field_certificate_none(),
                                                    value: "",
                                                  },
                                                  ...usableCertificates.map(
                                                    (certificate) => ({
                                                      label: `${certificate.name} · ${certificate.domains.join(", ")}`,
                                                      value: certificate.id,
                                                    }),
                                                  ),
                                                ]}
                                                value={field.state.value}
                                                onValueChange={(id) => {
                                                  field.handleChange(id ?? "");
                                                  if (!id) {
                                                    form.setFieldValue(
                                                      "tlsServerName",
                                                      "",
                                                    );
                                                    return;
                                                  }
                                                  const selected =
                                                    usableCertificates.find(
                                                      (item) => item.id === id,
                                                    );
                                                  form.setFieldValue(
                                                    "tlsServerName",
                                                    selected?.domains[0] ?? "",
                                                  );
                                                }}
                                              >
                                                <SelectTrigger>
                                                  <SelectValue
                                                    placeholder={m.admin_proxies_nodes_field_certificate_placeholder()}
                                                  />
                                                </SelectTrigger>
                                                <SelectPopup>
                                                  <SelectItem value="">
                                                    {m.admin_proxies_nodes_field_certificate_none()}
                                                  </SelectItem>
                                                  {usableCertificates.length ===
                                                  0 ? (
                                                    <div className="px-3 py-2 text-xs text-muted-foreground">
                                                      {m.admin_proxies_nodes_field_certificate_empty()}
                                                    </div>
                                                  ) : (
                                                    usableCertificates.map(
                                                      (certificate) => (
                                                        <SelectItem
                                                          key={certificate.id}
                                                          value={certificate.id}
                                                        >
                                                          {certificate.name} ·{" "}
                                                          {certificate.domains.join(
                                                            ", ",
                                                          )}
                                                        </SelectItem>
                                                      ),
                                                    )
                                                  )}
                                                </SelectPopup>
                                              </Select>
                                              <p className="text-xs text-muted-foreground">
                                                {m.admin_proxies_nodes_field_certificate_managed_help()}
                                              </p>
                                            </Field>
                                          )}
                                        </form.Field>
                                        <form.Field name="tlsServerName">
                                          {(field) => (
                                            <Field>
                                              <FieldLabel>
                                                {m.admin_proxies_nodes_field_tls_server_name()}
                                              </FieldLabel>
                                              <Input
                                                value={field.state.value}
                                                disabled={
                                                  !form.store.state.values
                                                    .certificateId
                                                }
                                                onValueChange={(value) =>
                                                  field.handleChange(value)
                                                }
                                              />
                                            </Field>
                                          )}
                                        </form.Field>
                                      </div>
                                    ) : null}
                                    {tlsEnabled && realityEnabled ? (
                                      <p className="text-xs text-muted-foreground">
                                        {m.admin_proxies_nodes_tls_reality_help()}
                                      </p>
                                    ) : null}
                                    <NodeCertificateGuidance
                                      usage={usage}
                                      deployment={deployment}
                                      unusableCount={unusableCount}
                                      isReloading={isCertificatesFetching}
                                      onReload={() =>
                                        void refetchCertificates()
                                      }
                                    />
                                    {/* Step 3: non-material TLS advanced options. */}
                                    {tlsEnabled && advancedNode ? (
                                      <div className="flex flex-col gap-4">
                                        <p className="text-sm font-medium">
                                          {m.admin_proxies_nodes_tls_advanced()}
                                        </p>
                                        {advancedNode}
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              }}
                            </form.Subscribe>
                          ) : (
                            s.node
                          )}
                        </CardPanel>
                      </Card>
                    </TabsPanel>
                  ))}
                </Tabs>
              );
            }}
          </form.Subscribe>
        </form>
      </PageContent>
    </WorkspaceViewport>
  );
}
