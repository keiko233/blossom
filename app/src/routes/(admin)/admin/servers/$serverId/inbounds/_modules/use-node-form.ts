import { useForm } from "@tanstack/react-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import {
  defaultsFromSchema,
  pruneSettings,
} from "@/components/schema-form/schema-defaults";
import { toastManager } from "@/components/ui/toast";
import {
  BLOSSOM_VLESS_FLOW_SETTING_KEY,
  extractVlessUserFlow,
  stripBlossomNodeMetaSettings,
} from "@/lib/singbox-crypto-helpers";
import type { JsonValue } from "@/orpc/proxy/schema";
import {
  isNodeRealityEnabled,
  isNodeTlsEnabled,
  NODE_PROTOCOLS,
  type NodeProtocol,
  protocolSupportsTls,
  settingsSchemaFor,
  withoutNodeTlsMaterial,
} from "@/orpc/proxy/sing-box-registry";
import { m } from "@/paraglide/messages";
import { createNode, NODES_QUERY_KEY, updateNode } from "@/query/nodes";
import type { NodeDetail } from "@/query/nodes";
import { SERVERS_QUERY_KEY } from "@/query/servers";

export interface NodeFormValues {
  name: string;
  remark: string;
  tags: string;
  enabled: boolean;
  serverId: string;
  certificateId: string;
  tlsServerName: string;
  // Address override. Empty string means "no override": send `null` to the
  // backend so the node falls back to its server's address.
  address: string;
  listenPort: number;
  protocol: NodeProtocol;
  // Native sing-box inbound fragment (managed fields omitted); rendered by SchemaForm.
  settings: Record<string, unknown>;
}

export function settingsDefaults(
  protocol: NodeProtocol,
): Record<string, unknown> {
  return defaultsFromSchema(settingsSchemaFor(protocol)) as Record<
    string,
    unknown
  >;
}

function defaultValues(node: NodeDetail | undefined): NodeFormValues {
  const protocol = node?.protocol ?? NODE_PROTOCOLS[0];
  // `NodeFormPage` only renders when there is at least one server (see create
  // page guard); when editing, the node's existing server is the default.
  return {
    name: node?.name ?? "",
    remark: node?.remark ?? "",
    tags: (node?.tags ?? []).join(", "),
    enabled: node?.enabled ?? true,
    serverId: node?.serverId ?? "",
    certificateId: node?.certificateId ?? "",
    tlsServerName: node?.tlsServerName ?? "",
    address: node?.address ?? "",
    listenPort: node?.listenPort ?? 443,
    protocol,
    settings: node?.settings ?? settingsDefaults(protocol),
  };
}

function toPayload(v: NodeFormValues) {
  const usesManagedCertificate =
    protocolSupportsTls(v.protocol) &&
    isNodeTlsEnabled(v.settings) &&
    !isNodeRealityEnabled(v.settings) &&
    Boolean(v.certificateId);
  // X.509 material and the raw `server_name` are never node-owned: strip them
  // from the fragment regardless of whether a certificate is selected, so
  // manual/historical material can never survive a save.
  // Blossom-only VLESS per-user flow metadata is not part of the sing-box
  // inbound schema, so preserve it across `pruneSettings`.
  const vlessFlow = extractVlessUserFlow(v.protocol, v.settings);
  const pruned = pruneSettings(
    stripBlossomNodeMetaSettings(withoutNodeTlsMaterial(v.settings)),
    settingsSchemaFor(v.protocol),
  ) as Record<string, JsonValue> | undefined;
  const settings: Record<string, JsonValue> = vlessFlow
    ? { ...pruned, [BLOSSOM_VLESS_FLOW_SETTING_KEY]: vlessFlow }
    : (pruned ?? {});
  return {
    name: v.name,
    remark: v.remark || undefined,
    tags: v.tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
    enabled: v.enabled,
    serverId: v.serverId,
    certificateId: usesManagedCertificate ? v.certificateId : null,
    tlsServerName: usesManagedCertificate ? v.tlsServerName || null : null,
    // Empty override → null (fall back to server.address). A non-empty string
    // is the per-node override. `updateNode` distinguishes undefined (leave
    // alone) from null (clear); we never want to leave it alone on save.
    address: v.address.trim() === "" ? null : v.address.trim(),
    listenPort: v.listenPort,
    protocol: v.protocol,
    settings,
  };
}

// Extracted so `ReturnType` yields a concrete form type for sub-components.
function useNodeForm(
  node: NodeDetail | undefined,
  onSubmit: (values: NodeFormValues) => Promise<void>,
) {
  return useForm({
    defaultValues: defaultValues(node),
    onSubmit: async ({ value }) => {
      await onSubmit(value);
    },
  });
}

export type NodeForm = ReturnType<typeof useNodeForm>;

export interface UseNodeFormControllerOptions {
  node?: NodeDetail;
  /**
   * Called after a successful save with the submitted values. The create flow
   * no longer mints an agent token (the owning server carries it), so there is
   * no token to reveal.
   */
  onSuccess: (values: NodeFormValues) => void;
}

/**
 * Owns the create/update mutation and the form instance for the full-page node
 * editor. The route component remounts per node (keyed by id), so no reset
 * effect is needed. `createNode` returns only the row — no token, since the
 * owning server owns the agent credential.
 */
export function useNodeFormController({
  node,
  onSuccess,
}: UseNodeFormControllerOptions): { form: NodeForm; isEdit: boolean } {
  const queryClient = useQueryClient();
  const isEdit = Boolean(node);

  const mutation = useMutation({
    mutationFn: async (values: NodeFormValues) => {
      const payload = toPayload(values);
      if (node) {
        const result = await updateNode({ data: { id: node.id, ...payload } });
        if (result && typeof result === "object" && "ok" in result) {
          throw new Error(result.reason);
        }
        return;
      }
      const result = await createNode({ data: payload });
      if (result && typeof result === "object" && "ok" in result) {
        throw new Error(result.reason);
      }
    },
    onSuccess: async (_result, values) => {
      await queryClient.invalidateQueries({ queryKey: NODES_QUERY_KEY });
      // Server nodeCount changes on create/delete and (potentially) on
      // server-id edits; invalidate so the servers list reflects it.
      await queryClient.invalidateQueries({ queryKey: SERVERS_QUERY_KEY });
      toastManager.add({
        type: "success",
        title: isEdit
          ? m.admin_proxies_nodes_toast_updated()
          : m.admin_proxies_nodes_toast_created(),
      });
      onSuccess(values);
    },
    onError: () => {
      toastManager.add({
        type: "error",
        title: m.admin_proxies_nodes_toast_error(),
      });
    },
  });

  const form = useNodeForm(node, async (values) => {
    await mutation.mutateAsync(values);
  });

  return { form, isEdit };
}
