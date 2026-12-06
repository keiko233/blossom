import { Link } from "@tanstack/react-router";
import { AlertTriangleIcon, TriangleAlertIcon } from "lucide-react";
import type React from "react";

import { ChartSkeleton } from "@/components/app-shell/skeletons";
import { StackedBarChart } from "@/components/charts/stacked-bar-chart";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { Confirm } from "@/components/ui/confirm";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Meter, MeterIndicator, MeterTrack } from "@/components/ui/meter";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/components/ui/status-dot";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useLockFn } from "@/hooks/use-lock-fn";
import { formatBytes, formatDateTime } from "@/lib/format";
import type {
  ServerTrafficCycleDTO,
  ServerTrafficDTO,
  ServerTrafficDailyDTO,
  ServerTrafficState,
} from "@/lib/server-traffic-schema";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";

import { ServerTrafficToolbox } from "./server-traffic-toolbox";
import type { useServerTrafficMutations } from "./use-server-traffic";

type TrafficMutations = ReturnType<typeof useServerTrafficMutations>;

interface TrafficStateContent {
  label: () => string;
  tone: "success" | "warning" | "danger" | "info" | "muted";
  badge: "success" | "warning" | "error" | "info" | "secondary";
}

/** One shared label/tone map for the badge, meter and suspended banner. */
const trafficStateContent: Record<ServerTrafficState, TrafficStateContent> = {
  ok: {
    label: m.admin_servers_traffic_state_ok,
    tone: "success",
    badge: "success",
  },
  warning: {
    label: m.admin_servers_traffic_state_warning,
    tone: "warning",
    badge: "warning",
  },
  exhausted: {
    label: m.admin_servers_traffic_state_exhausted,
    tone: "danger",
    badge: "error",
  },
  suspended_quota: {
    label: m.admin_servers_traffic_state_suspended_quota,
    tone: "danger",
    badge: "error",
  },
  suspended_manual: {
    label: m.admin_servers_traffic_state_suspended_manual,
    tone: "warning",
    badge: "warning",
  },
  bypassed: {
    label: m.admin_servers_traffic_state_bypassed,
    tone: "info",
    badge: "info",
  },
  notify_only_exhausted: {
    label: m.admin_servers_traffic_state_notify_only_exhausted,
    tone: "warning",
    badge: "warning",
  },
};

const meterToneClass: Record<TrafficStateContent["tone"], string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  info: "bg-info",
  muted: "bg-muted-foreground",
};

/** Period-end time in the quota's own timezone, including the zone label. */
function formatPeriodEnd(end: string, timeZone: string): string {
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).format(new Date(end));
}

/** UTC-day axis labels: compact on the axis, dated in the tooltip. */
function formatDay(start: number, kind: "axis" | "full"): string {
  const date = new Date(start);
  return new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC",
    ...(kind === "full"
      ? { year: "numeric", month: "short", day: "numeric" }
      : { month: "short", day: "numeric" }),
  }).format(date);
}

function dailyPoints(days: readonly ServerTrafficDailyDTO[]) {
  return days.map((row) => {
    const instant = new Date(`${row.day}T00:00:00.000Z`);
    return {
      start: instant.getTime(),
      values: [row.txBytes, row.rxBytes],
    };
  });
}

function projectionText(traffic: ServerTrafficDTO): string | null {
  const projection = traffic.projection;
  if (projection.confidence === "none" || !projection.exhaustsAt) {
    return null;
  }
  const date = new Intl.DateTimeFormat(undefined, {
    timeZone: traffic.config.resetTimezone,
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(new Date(projection.exhaustsAt));
  return projection.exhaustsBeforeReset
    ? m.admin_servers_traffic_projection_exhausts_before({ date })
    : m.admin_servers_traffic_projection_exhausts_after({ date });
}

function cyclesTable(cycles: readonly ServerTrafficCycleDTO[]) {
  return (
    <Table
      aria-label={m.admin_servers_traffic_cycles_title()}
      className="border-t"
      variant="pane"
    >
      <TableHeader>
        <TableRow>
          <TableHead>{m.admin_servers_traffic_cycle_period()}</TableHead>
          <TableHead className="text-end">
            {m.admin_servers_traffic_cycle_billed()}
          </TableHead>
          <TableHead className="text-end">
            {m.admin_servers_traffic_cycle_quota()}
          </TableHead>
          <TableHead className="text-end">
            {m.admin_servers_traffic_cycle_close()}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {cycles.map((cycle) => (
          <TableRow key={cycle.id}>
            <TableCell className="tabular-nums">
              {formatDateTime(cycle.periodStart)}
              <span className="text-muted-foreground"> → </span>
              {cycle.periodEnd ? formatDateTime(cycle.periodEnd) : "—"}
            </TableCell>
            <TableCell className="text-end tabular-nums">
              {formatBytes(cycle.billedBytes)}
              {cycle.exhausted ? (
                <Badge className="ms-1.5" size="sm" variant="warning">
                  {m.admin_servers_traffic_cycle_exhausted()}
                </Badge>
              ) : null}
            </TableCell>
            <TableCell className="text-end tabular-nums">
              {formatBytes(cycle.quotaBytes)}
            </TableCell>
            <TableCell className="text-end">
              {cycle.closeReason === "manual_reset"
                ? m.admin_servers_traffic_close_manual_reset()
                : m.admin_servers_traffic_close_rollover()}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export interface ServerTrafficCardProps {
  traffic: ServerTrafficDTO;
  mutations: TrafficMutations;
}

/**
 * Overview traffic card: usage, state, reset timing, projection, daily
 * rx/tx trend, cycles and the operator toolbox. Dense and flat inside the
 * existing overview card column; the table is full-bleed with `variant="pane"`.
 */
export function ServerTrafficCard({
  traffic,
  mutations,
}: ServerTrafficCardProps): React.ReactElement {
  const state = trafficStateContent[traffic.state];
  const suspended =
    traffic.state === "suspended_quota" || traffic.state === "suspended_manual";
  const reset =
    traffic.period.end === null
      ? m.admin_servers_traffic_reset_none()
      : m.admin_servers_traffic_reset_in({
          days: traffic.period.daysUntilReset ?? 0,
          date: formatPeriodEnd(
            traffic.period.end,
            traffic.config.resetTimezone,
          ),
        });
  const daily = dailyPoints(traffic.daily);
  const dailySeries = [
    { label: m.admin_servers_traffic_tx(), color: "var(--chart-up)" },
    { label: m.admin_servers_traffic_rx(), color: "var(--chart-down)" },
  ];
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
  const projection = projectionText(traffic);

  return (
    <Card
      className="min-w-0"
      render={<section aria-labelledby="server-traffic-title" />}
    >
      <CardHeader className="items-start border-b py-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <CardTitle
            className="text-sm font-semibold"
            id="server-traffic-title"
          >
            {m.admin_servers_traffic_title()}
          </CardTitle>
          <Badge size="sm" variant={state.badge}>
            <StatusDot className="size-1.5" tone={state.tone} />
            {state.label()}
          </Badge>
        </div>
        <CardDescription className="tabular-nums">
          {m.admin_servers_traffic_period_summary({
            start: formatPeriodEnd(
              traffic.period.start,
              traffic.config.resetTimezone,
            ),
            end:
              traffic.period.end === null
                ? m.admin_servers_traffic_period_none()
                : formatPeriodEnd(
                    traffic.period.end,
                    traffic.config.resetTimezone,
                  ),
          })}
        </CardDescription>
        <CardAction className="self-center">
          <ServerTrafficToolbox mutations={mutations} traffic={traffic} />
        </CardAction>
      </CardHeader>

      <CardPanel className="flex flex-col gap-4 py-4">
        {suspended ? (
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertTitle>
              {traffic.suspendReason === "manual"
                ? m.admin_servers_traffic_suspended_manual_title()
                : m.admin_servers_traffic_suspended_quota_title()}
            </AlertTitle>
            <AlertDescription>
              {traffic.suspendedAt === null
                ? m.admin_servers_traffic_suspended_no_time()
                : m.admin_servers_traffic_suspended_since({
                    time: formatDateTime(traffic.suspendedAt),
                  })}{" "}
              {m.admin_servers_traffic_suspended_scope()}
            </AlertDescription>
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                loading={mutations.resume.isPending}
                onClick={() => void requestResume()}
              >
                {m.admin_servers_traffic_action_resume()}
              </Button>
            </AlertAction>
          </Alert>
        ) : null}

        <div data-slot="server-traffic-summary" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <span className="text-sm font-medium tabular-nums">
              {m.admin_servers_traffic_usage({
                used: formatBytes(traffic.period.usedBytes),
                quota: formatBytes(traffic.config.quotaBytes),
              })}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {m.admin_servers_traffic_percent_remaining({
                percent: Number(traffic.period.usedPercent.toFixed(1)),
                remaining: formatBytes(traffic.period.remainingBytes),
              })}
            </span>
          </div>
          <Meter
            aria-label={m.admin_servers_traffic_usage({
              used: formatBytes(traffic.period.usedBytes),
              quota: formatBytes(traffic.config.quotaBytes),
            })}
            max={traffic.config.quotaBytes}
            value={traffic.period.usedBytes}
          >
            <MeterTrack className="rounded-full">
              <MeterIndicator
                className={cn("transition-[width]", meterToneClass[state.tone])}
              />
            </MeterTrack>
          </Meter>
        </div>

        <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
          <div className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">
              {m.admin_servers_traffic_rx()}
            </dt>
            <dd className="font-medium tabular-nums">
              {formatBytes(traffic.period.rxBytes)}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">
              {m.admin_servers_traffic_tx()}
            </dt>
            <dd className="font-medium tabular-nums">
              {formatBytes(traffic.period.txBytes)}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">
              {m.admin_servers_traffic_remaining()}
            </dt>
            <dd className="font-medium tabular-nums">
              {formatBytes(traffic.period.remainingBytes)}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">
              {m.admin_servers_traffic_reset()}
            </dt>
            <dd className="font-medium">{reset}</dd>
          </div>
        </dl>

        {projection ? (
          <p className="text-xs text-muted-foreground">
            {projection}
            {traffic.projection.confidence === "low"
              ? ` ${m.admin_servers_traffic_projection_low_confidence()}`
              : null}
          </p>
        ) : null}

        <div className="flex flex-col gap-2 border-t pt-4">
          <h3 className="text-sm font-semibold">
            {m.admin_servers_traffic_daily_title()}
          </h3>
          {daily.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">
              {m.admin_servers_traffic_daily_empty()}
            </p>
          ) : (
            <StackedBarChart
              formatX={formatDay}
              height={176}
              labels={{
                chart: m.admin_servers_traffic_daily_chart(),
                hint: m.admin_traffic_chart_hint(),
                time: m.admin_traffic_chart_time(),
                total: m.admin_traffic_total(),
                timeZone: m.admin_traffic_utc(),
                empty: m.admin_traffic_chart_empty(),
              }}
              points={daily}
              series={dailySeries}
            />
          )}
        </div>

        {traffic.cycles.length > 0 ? (
          <div className="-mx-6 flex flex-col border-t pt-4">
            <h3 className="px-6 text-sm font-semibold">
              {m.admin_servers_traffic_cycles_title()}
            </h3>
            {cyclesTable(traffic.cycles)}
          </div>
        ) : null}
      </CardPanel>
    </Card>
  );
}

/** First-load skeleton matched to the final summary card. */
export function ServerTrafficCardSkeleton(): React.ReactElement {
  return (
    <Card
      className="min-w-0"
      render={<section aria-busy="true" role="status" />}
    >
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm font-semibold">
          {m.admin_servers_traffic_title()}
        </CardTitle>
        <Skeleton className="h-4 w-56" />
      </CardHeader>
      <CardPanel className="flex flex-col gap-4 py-4">
        <span className="sr-only">{m.admin_ui_loading()}</span>
        <div className="flex justify-between gap-4">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-4 w-28" />
        </div>
        <Skeleton className="h-2 w-full rounded-full" />
        <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((item) => (
            <div className="flex flex-col gap-2" key={item}>
              <Skeleton className="h-3 w-14" />
              <Skeleton className="h-4 w-20" />
            </div>
          ))}
        </div>
        <ChartSkeleton className="h-44" />
      </CardPanel>
    </Card>
  );
}

/** No quota: a compact prompt with the primary path to Settings. */
export function ServerTrafficEmpty({ serverId }: { serverId: string }) {
  return (
    <Card className="min-w-0" render={<section />}>
      <CardPanel>
        <Empty className="py-8">
          <EmptyHeader>
            <EmptyTitle className="text-base">
              {m.admin_servers_traffic_empty_title()}
            </EmptyTitle>
            <EmptyDescription>
              {m.admin_servers_traffic_empty_description()}
            </EmptyDescription>
          </EmptyHeader>
          <Button
            size="sm"
            render={
              <Link
                params={{ serverId }}
                to="/admin/servers/$serverId/settings"
              />
            }
          >
            {m.admin_servers_traffic_empty_action()}
          </Button>
        </Empty>
      </CardPanel>
    </Card>
  );
}

/** Query failure: inline alert with retry, no blanking of the rest of overview. */
export function ServerTrafficError({
  onRetry,
}: {
  onRetry: () => void;
}): React.ReactElement {
  return (
    <Card className="min-w-0" render={<section />}>
      <CardPanel className="py-6">
        <Alert variant="error">
          <AlertTriangleIcon />
          <AlertTitle>{m.admin_servers_traffic_error_title()}</AlertTitle>
          <AlertDescription>
            {m.admin_servers_traffic_error_description()}
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={onRetry}>
              {m.admin_servers_traffic_error_retry()}
            </Button>
          </AlertAction>
        </Alert>
      </CardPanel>
    </Card>
  );
}
