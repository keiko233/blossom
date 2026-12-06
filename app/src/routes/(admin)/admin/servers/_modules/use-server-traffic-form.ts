import { useForm } from "@tanstack/react-form";

import { useLockFn } from "@/hooks/use-lock-fn";
import {
  defaultTrafficFormValues,
  type ServerTrafficQuotaIssueCode,
  toServerTrafficQuotaInput,
} from "@/lib/server-traffic-form";
import type {
  ServerTrafficDTO,
  ServerTrafficQuotaInput,
} from "@/lib/server-traffic-schema";
import { m } from "@/paraglide/messages";

import {
  useServerTraffic,
  useServerTrafficMutations,
} from "./use-server-traffic";

/*
 * Settings-side traffic quota editor. The section mounts the form only after
 * `useServerTraffic` has settled, so initial values always come from the
 * stored DTO (or the no-quota defaults) instead of a transient loading state.
 */

export function useServerTrafficSectionQuery(serverId: string) {
  return useServerTraffic(serverId);
}

export function useServerTrafficFormController(
  serverId: string,
  traffic: ServerTrafficDTO | null,
) {
  const mutations = useServerTrafficMutations(serverId);
  const saveQuota = useLockFn((input: ServerTrafficQuotaInput) =>
    mutations.saveQuota.mutateAsync(input),
  );

  const form = useForm({
    defaultValues: defaultTrafficFormValues(traffic),
    validators: {
      onSubmit: ({ value }) => {
        const result = toServerTrafficQuotaInput(serverId, value);
        if (result.ok) return undefined;
        return {
          fields: { [result.issue.field]: issueMessage(result.issue.code) },
        };
      },
    },
    onSubmit: async ({ value, formApi }) => {
      const result = toServerTrafficQuotaInput(serverId, value);
      if (!result.ok) return;
      const saved = await saveQuota(result.input);
      if (saved?.ok) {
        formApi.reset(defaultTrafficFormValues(saved.traffic));
      }
    },
  });

  return { form, mutations };
}

function issueMessage(code: ServerTrafficQuotaIssueCode): string {
  switch (code) {
    case "quota":
      return m.admin_servers_traffic_validation_quota();
    case "multiplier":
      return m.admin_servers_traffic_validation_multiplier();
    case "interfaces":
      return m.admin_servers_traffic_validation_interfaces();
    case "reset_day":
      return m.admin_servers_traffic_validation_reset_day();
    case "timezone":
      return m.admin_servers_traffic_validation_timezone();
    case "thresholds":
      return m.admin_servers_traffic_validation_thresholds();
    default:
      return m.admin_servers_traffic_validation_generic();
  }
}

export type ServerTrafficForm = ReturnType<
  typeof useServerTrafficFormController
>["form"];

export interface ServerTrafficInterfaceOption {
  name: string;
  isDefaultPhysical: boolean;
  rxBytes: number | null;
  txBytes: number | null;
}

/** Observed interfaces plus configured names that have not reported yet. */
export function interfaceOptions(
  traffic: ServerTrafficDTO | null,
): ServerTrafficInterfaceOption[] {
  if (!traffic) return [];
  const observed = traffic.interfaces.map((row) => ({
    name: row.name,
    isDefaultPhysical: row.isDefaultPhysical,
    rxBytes: row.rxBytes,
    txBytes: row.txBytes,
  }));
  const configured = traffic.config.monitoredInterfaces
    .filter((name) => !observed.some((row) => row.name === name))
    .map((name) => ({
      name,
      isDefaultPhysical: false,
      rxBytes: null,
      txBytes: null,
    }));
  return [...observed, ...configured];
}
