import { useQuery } from "@tanstack/react-query";
import { RefreshCwIcon } from "lucide-react";
import type React from "react";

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
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/components/ui/status-dot";
import type { EmailProvider } from "@/lib/email-config";
import { formatBytes, formatDateTime, formatUptimeSeconds } from "@/lib/format";
import {
  classifyLatencyStatus,
  type CloudflareRuntimeMetrics,
  type DeployRuntime,
  type LatencyStatus,
  type NodeRuntimeMetrics,
} from "@/lib/runtime-info";
import { m } from "@/paraglide/messages";
import {
  getSystemPerformance,
  SYSTEM_PERFORMANCE_QUERY_KEY,
  type DatabasePingResult,
  type SystemPerformance,
  type SystemStatus,
} from "@/query/settings";

const RUNTIME_LABELS: Record<DeployRuntime, () => string> = {
  cloudflare: () => m.admin_settings_status_runtime_cloudflare(),
  vercel: () => m.admin_settings_status_runtime_vercel(),
  netlify: () => m.admin_settings_status_runtime_netlify(),
  node: () => m.admin_settings_status_runtime_node(),
  unknown: () => m.admin_settings_status_runtime_unknown(),
};

const EMAIL_PROVIDER_LABELS: Record<EmailProvider, () => string> = {
  resend: () => m.admin_settings_status_email_provider_resend(),
  smtp: () => m.admin_settings_status_email_provider_smtp(),
  cloudflare: () => m.admin_settings_status_email_provider_cloudflare(),
};

const LATENCY_TONES: Record<
  LatencyStatus,
  "success" | "info" | "warning" | "danger"
> = {
  good: "success",
  moderate: "info",
  slow: "warning",
  error: "danger",
};

const LATENCY_STATUS_LABELS: Record<LatencyStatus, () => string> = {
  good: () => m.admin_settings_performance_status_good(),
  moderate: () => m.admin_settings_performance_status_moderate(),
  slow: () => m.admin_settings_performance_status_slow(),
  error: () => m.admin_settings_performance_status_error(),
};

function ConfiguredBadge({
  configured,
}: {
  configured: boolean;
}): React.ReactElement {
  return configured ? (
    <Badge variant="success">{m.admin_settings_status_configured()}</Badge>
  ) : (
    <Badge variant="secondary">
      {m.admin_settings_status_not_configured()}
    </Badge>
  );
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex items-center justify-between gap-4 py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right">{children}</dd>
    </div>
  );
}

function LatencyValue({
  ping,
}: {
  ping: DatabasePingResult;
}): React.ReactElement {
  const status = classifyLatencyStatus(ping.latencyMs, ping.ok);
  const latency = ping.ok ? ping.latencyMs : null;
  return (
    <span className="inline-flex items-center gap-1.5">
      <StatusDot
        label={LATENCY_STATUS_LABELS[status]()}
        tone={LATENCY_TONES[status]}
      />
      {latency !== null ? (
        <span className="font-mono text-xs tabular-nums">
          {`${latency.toFixed(1)} ms`}
        </span>
      ) : (
        <Badge variant="error">
          {m.admin_settings_performance_unavailable()}
        </Badge>
      )}
    </span>
  );
}

function CloudflareRuntimeRows({
  metrics,
}: {
  metrics: CloudflareRuntimeMetrics;
}): React.ReactElement {
  const location = [metrics.colo, metrics.country].filter(Boolean).join(" · ");
  return (
    <>
      {location ? (
        <Row label={m.admin_settings_performance_colo()}>
          <span className="font-mono text-xs">{location}</span>
        </Row>
      ) : null}
      <Row label={m.admin_settings_performance_hyperdrive_fresh()}>
        <ConfiguredBadge configured={metrics.hyperdriveFreshConfigured} />
      </Row>
      <Row label={m.admin_settings_performance_hyperdrive_cached()}>
        <ConfiguredBadge configured={metrics.hyperdriveCachedConfigured} />
      </Row>
    </>
  );
}

function NodeRuntimeRows({
  metrics,
  eventLoopLagMs,
}: {
  metrics: NodeRuntimeMetrics;
  eventLoopLagMs: number | null;
}): React.ReactElement {
  const hasMemory =
    metrics.memoryHeapUsedBytes !== null &&
    metrics.memoryHeapTotalBytes !== null &&
    metrics.memoryRssBytes !== null;

  return (
    <>
      {metrics.nodeVersion ? (
        <Row label={m.admin_settings_performance_node_version()}>
          <span className="font-mono text-xs">{metrics.nodeVersion}</span>
        </Row>
      ) : null}
      {metrics.platform ? (
        <Row label={m.admin_settings_performance_platform()}>
          <span className="font-mono text-xs">{metrics.platform}</span>
        </Row>
      ) : null}
      {metrics.uptimeSeconds !== null ? (
        <Row label={m.admin_settings_performance_uptime()}>
          <span className="tabular-nums">
            {formatUptimeSeconds(metrics.uptimeSeconds)}
          </span>
        </Row>
      ) : null}
      {hasMemory ? (
        <Row label={m.admin_settings_performance_memory()}>
          <span className="font-mono text-xs tabular-nums">
            {m.admin_settings_performance_memory_value({
              heapUsed: formatBytes(metrics.memoryHeapUsedBytes ?? 0),
              heapTotal: formatBytes(metrics.memoryHeapTotalBytes ?? 0),
              rss: formatBytes(metrics.memoryRssBytes ?? 0),
            })}
          </span>
        </Row>
      ) : null}
      {eventLoopLagMs !== null ? (
        <Row label={m.admin_settings_performance_event_loop()}>
          <span className="font-mono text-xs tabular-nums">
            {`${eventLoopLagMs.toFixed(1)} ms`}
          </span>
        </Row>
      ) : null}
      {metrics.region ? (
        <Row label={m.admin_settings_performance_region()}>
          <span className="font-mono text-xs">{metrics.region}</span>
        </Row>
      ) : null}
    </>
  );
}

function PerformanceRows({
  data,
}: {
  data: SystemPerformance;
}): React.ReactElement {
  const metrics = data.metrics;
  const showCached =
    data.databaseCached.configured || data.runtime === "cloudflare";

  return (
    <dl className="divide-y">
      <Row label={m.admin_settings_performance_database_fresh()}>
        <LatencyValue ping={data.database} />
      </Row>
      {showCached ? (
        <Row label={m.admin_settings_performance_database_cached()}>
          {data.databaseCached.configured ? (
            <LatencyValue ping={data.databaseCached} />
          ) : (
            <ConfiguredBadge configured={false} />
          )}
        </Row>
      ) : null}
      {data.runtime !== "cloudflare" ? (
        <Row label={m.admin_settings_performance_redis()}>
          <ConfiguredBadge configured={metrics.redisConfigured} />
        </Row>
      ) : null}
      {metrics.runtime === "cloudflare" ? (
        <CloudflareRuntimeRows metrics={metrics} />
      ) : (
        <NodeRuntimeRows
          eventLoopLagMs={data.eventLoopLagMs}
          metrics={metrics}
        />
      )}
      <Row label={m.admin_settings_performance_last_checked()}>
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatDateTime(data.measuredAt)}
        </span>
      </Row>
    </dl>
  );
}

function PerformanceSkeleton(): React.ReactElement {
  return (
    <div className="divide-y" role="status" aria-busy="true">
      <span className="sr-only">{m.admin_settings_performance_loading()}</span>
      {Array.from({ length: 5 }, (_, index) => (
        <div
          key={index}
          className="flex items-center justify-between gap-4 py-2"
        >
          <Skeleton className="h-3 w-28" />
          <Skeleton className="h-3 w-16" />
        </div>
      ))}
    </div>
  );
}

/**
 * Read-only facts about the deployment. Only names, URLs and "configured or
 * not" flags: the server never sends keys or secrets for this card.
 */
export function SystemStatusCard({
  status,
}: {
  status: SystemStatus;
}): React.ReactElement {
  const performance = useQuery({
    queryKey: SYSTEM_PERFORMANCE_QUERY_KEY,
    queryFn: () => getSystemPerformance(),
  });

  return (
    <Card
      id="settings-status"
      className="scroll-mt-(--page-header-h)"
      render={<section />}
    >
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm font-semibold">
          {m.admin_settings_status_title()}
        </CardTitle>
        <CardDescription className="text-xs">
          {m.admin_settings_status_description()}
        </CardDescription>
        <CardAction className="self-center">
          <Button
            loading={performance.isFetching && !performance.isPending}
            size="sm"
            variant="ghost"
            onClick={() => void performance.refetch()}
          >
            <RefreshCwIcon />
            {m.admin_settings_performance_refresh()}
          </Button>
        </CardAction>
      </CardHeader>
      <CardPanel className="flex flex-col gap-5">
        <dl className="divide-y">
          <Row label={m.admin_settings_status_app_name()}>{status.appName}</Row>
          <Row label={m.admin_settings_status_auth_url()}>
            <span className="font-mono text-xs">{status.authUrl}</span>
          </Row>
          <Row label={m.admin_settings_status_email()}>
            {status.emailProvider ? (
              EMAIL_PROVIDER_LABELS[status.emailProvider]()
            ) : (
              <ConfiguredBadge configured={false} />
            )}
          </Row>
          <Row label="GitHub">
            <ConfiguredBadge configured={status.socialProviders.github} />
          </Row>
          <Row label="Google">
            <ConfiguredBadge configured={status.socialProviders.google} />
          </Row>
          <Row label={m.admin_settings_status_runtime()}>
            {RUNTIME_LABELS[status.runtime]()}
          </Row>
          <Row label={m.admin_settings_status_database()}>
            <span className="font-mono text-xs">{status.databaseDriver}</span>
          </Row>
        </dl>
        <div className="flex flex-col gap-2 border-t pt-4">
          <h3 className="text-xs font-medium text-muted-foreground">
            {m.admin_settings_performance_title()}
          </h3>
          {performance.isPending ? (
            <PerformanceSkeleton />
          ) : performance.data ? (
            <PerformanceRows data={performance.data} />
          ) : (
            <p className="text-xs text-muted-foreground">
              {m.admin_settings_performance_error()}
            </p>
          )}
        </div>
      </CardPanel>
    </Card>
  );
}
