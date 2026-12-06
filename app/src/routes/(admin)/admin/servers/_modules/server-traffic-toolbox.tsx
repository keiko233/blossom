import {
  alignAdjustmentBytes,
  billedBytes,
} from "@blossom/domain/server-traffic";
import { EllipsisIcon } from "lucide-react";
import type React from "react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Confirm } from "@/components/ui/confirm";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { useLockFn } from "@/hooks/use-lock-fn";
import { formatBytes } from "@/lib/format";
import {
  BYTES_PER_GIB,
  BYTES_PER_TIB,
  bytesToTrafficAmount,
  parseTrafficAmount,
  TRAFFIC_QUOTA_UNITS,
  type TrafficQuotaUnit,
} from "@/lib/server-traffic-form";
import type { ServerTrafficDTO } from "@/lib/server-traffic-schema";
import { m } from "@/paraglide/messages";

import type { useServerTrafficMutations } from "./use-server-traffic";

type TrafficMutations = ReturnType<typeof useServerTrafficMutations>;

interface AlignValues {
  amount: string;
  unit: TrafficQuotaUnit;
}

function periodEndLabel(traffic: ServerTrafficDTO): string {
  if (traffic.period.end === null) {
    return m.admin_servers_traffic_period_none();
  }
  return new Intl.DateTimeFormat(undefined, {
    timeZone: traffic.config.resetTimezone,
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZoneName: "short",
  }).format(new Date(traffic.period.end));
}

function ResetPeriodDialog({
  mutations,
  onClose,
}: {
  mutations: TrafficMutations;
  onClose: () => void;
}): React.ReactElement {
  const [keepAdjustment, setKeepAdjustment] = useState(false);
  const reset = useLockFn(async () => {
    const confirmed = await Confirm.call({
      title: m.admin_servers_traffic_reset_title(),
      description: m.admin_servers_traffic_reset_description(),
      confirmLabel: m.admin_servers_traffic_reset_confirm(),
      cancelLabel: m.admin_servers_traffic_cancel(),
      destructive: true,
      onConfirm: async () => {
        const result = await mutations.resetPeriod.mutateAsync(keepAdjustment);
        if (!result.ok) throw new Error(result.reason);
      },
    });
    if (confirmed) onClose();
  });

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !mutations.resetPeriod.isPending) onClose();
      }}
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{m.admin_servers_traffic_reset_title()}</DialogTitle>
          <DialogDescription>
            {m.admin_servers_traffic_reset_description()}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6">
          <div className="flex items-start gap-3">
            <Switch
              aria-label={m.admin_servers_traffic_reset_keep_adjustment()}
              checked={keepAdjustment}
              onCheckedChange={setKeepAdjustment}
            />
            <div className="flex flex-col gap-0.5">
              <Label>{m.admin_servers_traffic_reset_keep_adjustment()}</Label>
              <p className="text-xs text-muted-foreground">
                {m.admin_servers_traffic_reset_keep_adjustment_hint()}
              </p>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={onClose}
            disabled={mutations.resetPeriod.isPending}
          >
            {m.admin_servers_traffic_cancel()}
          </Button>
          <Button
            variant="destructive"
            loading={mutations.resetPeriod.isPending}
            onClick={() => void reset()}
          >
            {m.admin_servers_traffic_reset_continue()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Operator actions for one quota. Impactful actions confirm first; every
 * mutation uses `useLockFn` so double-clicks cannot submit twice, and the
 * success/error toasts come from the shared mutation hook.
 */
export function ServerTrafficToolbox({
  traffic,
  mutations,
}: {
  traffic: ServerTrafficDTO;
  mutations: TrafficMutations;
}): React.ReactElement {
  const [alignOpen, setAlignOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const suspended =
    traffic.state === "suspended_quota" || traffic.state === "suspended_manual";
  const busy =
    mutations.align.isPending ||
    mutations.bypass.isPending ||
    mutations.suspend.isPending ||
    mutations.resume.isPending ||
    mutations.resetPeriod.isPending;

  const requestBypass = useLockFn(async () => {
    await Confirm.call({
      title: traffic.bypassUntilPeriodEnd
        ? m.admin_servers_traffic_bypass_cancel_title()
        : m.admin_servers_traffic_bypass_grant_title(),
      description: traffic.bypassUntilPeriodEnd
        ? m.admin_servers_traffic_bypass_cancel_description()
        : traffic.period.end === null
          ? m.admin_servers_traffic_bypass_grant_description_none()
          : m.admin_servers_traffic_bypass_grant_description({
              date: periodEndLabel(traffic),
            }),
      confirmLabel: traffic.bypassUntilPeriodEnd
        ? m.admin_servers_traffic_bypass_cancel_confirm()
        : m.admin_servers_traffic_bypass_grant_confirm(),
      cancelLabel: m.admin_servers_traffic_cancel(),
      onConfirm: async () => {
        const result = await mutations.bypass.mutateAsync(
          !traffic.bypassUntilPeriodEnd,
        );
        if (!result.ok) throw new Error(result.reason);
      },
    });
  });

  const requestSuspend = useLockFn(async () => {
    await Confirm.call({
      title: m.admin_servers_traffic_suspend_title(),
      description: m.admin_servers_traffic_suspend_description(),
      confirmLabel: m.admin_servers_traffic_suspend_confirm(),
      cancelLabel: m.admin_servers_traffic_cancel(),
      destructive: true,
      onConfirm: async () => {
        const result = await mutations.suspend.mutateAsync();
        if (!result.ok) throw new Error(result.reason);
      },
    });
  });

  const requestResume = useLockFn(async () => {
    await Confirm.call({
      title: m.admin_servers_traffic_resume_title(),
      description:
        traffic.period.usedBytes >= traffic.config.quotaBytes
          ? m.admin_servers_traffic_resume_over_quota_description()
          : m.admin_servers_traffic_resume_description(),
      confirmLabel: m.admin_servers_traffic_resume_confirm(),
      cancelLabel: m.admin_servers_traffic_cancel(),
      onConfirm: async () => {
        const result = await mutations.resume.mutateAsync();
        if (!result.ok) throw new Error(result.reason);
      },
    });
  });

  return (
    <>
      <Menu>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    aria-label={m.admin_servers_traffic_actions_label()}
                    loading={busy}
                    size="icon-sm"
                    variant="outline"
                  />
                }
              />
            }
          >
            <EllipsisIcon />
          </TooltipTrigger>
          <TooltipPopup>{m.admin_servers_traffic_actions_label()}</TooltipPopup>
        </Tooltip>
        <MenuPopup align="end">
          <MenuItem onClick={() => setAlignOpen(true)}>
            {m.admin_servers_traffic_action_align()}
          </MenuItem>
          <MenuItem onClick={() => void requestBypass()}>
            {traffic.bypassUntilPeriodEnd
              ? m.admin_servers_traffic_action_cancel_bypass()
              : m.admin_servers_traffic_action_grant_bypass()}
          </MenuItem>
          <MenuItem onClick={() => setResetOpen(true)}>
            {m.admin_servers_traffic_action_reset()}
          </MenuItem>
          <MenuSeparator />
          {suspended ? (
            <MenuItem onClick={() => void requestResume()}>
              {m.admin_servers_traffic_action_resume()}
            </MenuItem>
          ) : (
            <MenuItem
              onClick={() => void requestSuspend()}
              variant="destructive"
            >
              {m.admin_servers_traffic_action_suspend()}
            </MenuItem>
          )}
        </MenuPopup>
      </Menu>

      {alignOpen ? (
        <AlignUsageDialog
          mutations={mutations}
          onClose={() => setAlignOpen(false)}
          traffic={traffic}
        />
      ) : null}

      {resetOpen ? (
        <ResetPeriodDialog
          mutations={mutations}
          onClose={() => setResetOpen(false)}
        />
      ) : null}
    </>
  );
}

function AlignUsageDialog({
  traffic,
  mutations,
  onClose,
}: {
  traffic: ServerTrafficDTO;
  mutations: TrafficMutations;
  onClose: () => void;
}): React.ReactElement {
  const initial = bytesToTrafficAmount(traffic.period.usedBytes);
  const [values, setValues] = useState<AlignValues>({
    amount: initial.amount,
    unit: initial.unit,
  });
  const parsed = parseTrafficAmount(values.amount, { allowZero: true });
  const providerUsedBytes =
    parsed === null
      ? null
      : Math.round(
          parsed * (values.unit === "TB" ? BYTES_PER_TIB : BYTES_PER_GIB),
        );
  const preview =
    providerUsedBytes === null
      ? null
      : alignAdjustmentBytes({
          rxBytes: traffic.period.rxBytes,
          txBytes: traffic.period.txBytes,
          billingMode: traffic.config.billingMode,
          multiplier: traffic.config.multiplier,
          providerUsedBytes,
        });

  const save = useLockFn(async () => {
    if (providerUsedBytes === null) return;
    const result = await mutations.align.mutateAsync(providerUsedBytes);
    if (result.ok) onClose();
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !mutations.align.isPending) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{m.admin_servers_traffic_align_title()}</DialogTitle>
          <DialogDescription>
            {m.admin_servers_traffic_align_description()}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
            <Field>
              <FieldLabel>
                {m.admin_servers_traffic_align_vendor_used()}
              </FieldLabel>
              <Input
                inputMode="decimal"
                value={values.amount}
                onValueChange={(value) =>
                  setValues((current) => ({ ...current, amount: value }))
                }
              />
            </Field>
            <Field>
              <FieldLabel>{m.admin_servers_traffic_align_unit()}</FieldLabel>
              <Select
                value={values.unit}
                onValueChange={(value) =>
                  setValues((current) => ({
                    ...current,
                    unit: value as TrafficQuotaUnit,
                  }))
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRAFFIC_QUOTA_UNITS.map((unit) => (
                    <SelectItem key={unit} value={unit}>
                      {unit}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <AlignPreview
            billed={billedBytes({
              rxBytes: traffic.period.rxBytes,
              txBytes: traffic.period.txBytes,
              billingMode: traffic.config.billingMode,
              multiplier: traffic.config.multiplier,
            })}
            providerUsedBytes={providerUsedBytes}
            adjustment={preview}
          />
        </div>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={onClose}
            disabled={mutations.align.isPending}
          >
            {m.admin_servers_traffic_cancel()}
          </Button>
          <Button
            loading={mutations.align.isPending}
            disabled={providerUsedBytes === null}
            onClick={() => void save()}
          >
            {m.admin_servers_traffic_align_save()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AlignPreview({
  billed,
  providerUsedBytes,
  adjustment,
}: {
  billed: number;
  providerUsedBytes: number | null;
  adjustment: number | null;
}): React.ReactElement {
  return (
    <dl className="grid gap-2 rounded-lg bg-muted/32 p-3 text-xs sm:grid-cols-3">
      <div className="flex flex-col gap-0.5">
        <dt className="text-muted-foreground">
          {m.admin_servers_traffic_align_local_billed()}
        </dt>
        <dd className="tabular-nums">{formatBytes(billed)}</dd>
      </div>
      <div className="flex flex-col gap-0.5">
        <dt className="text-muted-foreground">
          {m.admin_servers_traffic_align_vendor_reported()}
        </dt>
        <dd className="tabular-nums">
          {providerUsedBytes === null ? "—" : formatBytes(providerUsedBytes)}
        </dd>
      </div>
      <div className="flex flex-col gap-0.5">
        <dt className="text-muted-foreground">
          {m.admin_servers_traffic_align_adjustment()}
        </dt>
        <dd className="font-medium tabular-nums">
          {adjustment === null ? "—" : formatSignedBytes(adjustment)}
        </dd>
      </div>
    </dl>
  );
}

function formatSignedBytes(value: number): string {
  return value >= 0 ? `+${formatBytes(value)}` : `-${formatBytes(-value)}`;
}
