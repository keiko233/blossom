import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RefreshCwIcon, SquareIcon, TerminalIcon } from "lucide-react";
import type React from "react";
import { useEffect, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { automationStatusLabel } from "@/lib/automation-display";
import { m } from "@/paraglide/messages";
import {
  AUTOMATION_JOBS_QUERY_KEY,
  cancelAutomationJob,
  getAutomationJobDetail,
  retryFailedAutomationHosts,
} from "@/query/automation";

export const Route = createFileRoute("/(admin)/admin/automation/jobs/$jobId")({
  staticData: {
    crumb: () => m.admin_automation_job_crumb(),
  },
  component: AutomationJobDetailPage,
});

interface LiveEventItem {
  seq: number;
  serverId: string | null;
  eventType: string;
  taskName: string | null;
  stdout: string;
}

function statusBadgeVariant(
  status: string,
): "default" | "secondary" | "success" | "destructive" {
  if (status === "succeeded" || status === "ok" || status === "changed") {
    return "success";
  }
  if (status === "failed" || status === "unreachable") {
    return "destructive";
  }
  if (status === "running") {
    return "default";
  }
  return "secondary";
}

function AutomationJobDetailPage(): React.ReactElement {
  const { jobId } = Route.useParams();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [liveEvents, setLiveEvents] = useState<LiveEventItem[]>([]);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);

  const detailQueryKey = useMemo(
    () => [...AUTOMATION_JOBS_QUERY_KEY, jobId] as const,
    [jobId],
  );

  const { data, isPending, isError, error } = useQuery({
    queryKey: detailQueryKey,
    queryFn: () => getAutomationJobDetail({ data: { id: jobId } }),
    refetchInterval: (query) => {
      const status = query.state.data?.job.status;
      return status === "queued" || status === "running" ? 4000 : false;
    },
  });

  const jobStatus = data?.job.status;
  const isActive = jobStatus === "queued" || jobStatus === "running";

  useEffect(() => {
    setSelectedHostId(null);
    setLiveEvents([]);
  }, [jobId]);

  useEffect(() => {
    if (!isActive) return;
    const es = new EventSource(`/api/automation/jobs/${jobId}/events`);
    es.addEventListener("job_event", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as LiveEventItem;
        setLiveEvents((prev) => {
          if (prev.some((p) => p.seq === parsed.seq)) return prev;
          return [...prev, parsed];
        });
      } catch {
        // ignore
      }
    });
    es.addEventListener("job_done", () => {
      void queryClient.invalidateQueries({ queryKey: detailQueryKey });
      es.close();
    });
    es.onerror = () => {
      void queryClient.invalidateQueries({ queryKey: detailQueryKey });
    };
    return () => {
      es.close();
    };
  }, [jobId, isActive, queryClient, detailQueryKey]);

  const retryMutation = useMutation({
    mutationFn: () => retryFailedAutomationHosts({ data: { id: jobId } }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({
        queryKey: AUTOMATION_JOBS_QUERY_KEY,
      });
      void navigate({
        to: "/admin/automation/jobs/$jobId",
        params: { jobId: created.id },
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => cancelAutomationJob({ data: { id: jobId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: detailQueryKey });
    },
  });

  const mergedEvents = useMemo(() => {
    const bySeq = new Map<number, LiveEventItem>();
    for (const e of data?.events ?? []) {
      bySeq.set(e.seq, {
        seq: e.seq,
        serverId: e.serverId,
        eventType: e.eventType,
        taskName: e.taskName,
        stdout: e.stdout,
      });
    }
    for (const e of liveEvents) {
      bySeq.set(e.seq, e);
    }
    return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
  }, [data?.events, liveEvents]);

  if (isError) {
    return (
      <div className="p-6 text-sm text-destructive">
        {error instanceof Error
          ? error.message
          : m.admin_automation_job_load_error()}
      </div>
    );
  }

  if (isPending || !data) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        {m.admin_automation_job_loading()}
      </div>
    );
  }

  const { job, hosts } = data;
  const filteredEvents = selectedHostId
    ? mergedEvents.filter(
        (e) => e.serverId === selectedHostId || e.serverId === null,
      )
    : mergedEvents;

  const hasFailedHosts = hosts.some(
    (h) => h.status === "failed" || h.status === "unreachable",
  );

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold">
              {job.playbookSlug}
              {job.checkMode
                ? ` ${m.admin_automation_job_check_mode_suffix()}`
                : ""}
            </h1>
            <Badge variant={statusBadgeVariant(job.status)}>
              {automationStatusLabel(job.status)}
            </Badge>
          </div>
          <p className="font-mono text-xs text-muted-foreground">
            {m.admin_automation_job_meta({
              id: job.id,
              summary:
                job.summaryMessage ?? m.admin_automation_job_in_progress(),
            })}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {hasFailedHosts ? (
            <Button
              variant="outline"
              disabled={retryMutation.isPending}
              onClick={() => retryMutation.mutate()}
            >
              <RefreshCwIcon className="size-4" />
              {m.admin_automation_job_retry_failed()}
            </Button>
          ) : null}
          {isActive ? (
            <Button
              variant="destructive"
              disabled={cancelMutation.isPending}
              onClick={() => cancelMutation.mutate()}
            >
              <SquareIcon className="size-4" />
              {m.admin_automation_job_cancel()}
            </Button>
          ) : null}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>
            {m.admin_automation_job_matrix_title({ count: hosts.length })}
          </CardTitle>
          <CardDescription>
            {m.admin_automation_job_matrix_description()}
          </CardDescription>
        </CardHeader>
        <CardPanel className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b text-muted-foreground">
              <tr>
                <th className="py-2 pr-4">
                  {m.admin_automation_job_col_host()}
                </th>
                <th className="py-2 pr-4">
                  {m.admin_automation_job_col_status()}
                </th>
                <th className="py-2 pr-4">
                  {m.admin_automation_job_col_counts()}
                </th>
                <th className="py-2">{m.admin_automation_job_col_last()}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {hosts.map((h) => (
                <tr
                  key={h.id}
                  onClick={() =>
                    setSelectedHostId(
                      selectedHostId === h.serverId ? null : h.serverId,
                    )
                  }
                  className={`cursor-pointer hover:bg-muted/30 ${
                    selectedHostId === h.serverId ? "bg-muted/40" : ""
                  }`}
                >
                  <td className="py-2 pr-4 font-mono font-medium">
                    {h.hostLabel}
                  </td>
                  <td className="py-2 pr-4">
                    <Badge variant={statusBadgeVariant(h.status)}>
                      {automationStatusLabel(h.status)}
                    </Badge>
                  </td>
                  <td className="py-2 pr-4 font-mono">
                    {h.okCount} / {h.changedCount} /{" "}
                    {h.failedCount + h.unreachableCount}
                  </td>
                  <td className="py-2 text-muted-foreground">
                    {h.lastError ?? h.lastTaskName ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardPanel>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <TerminalIcon className="size-4 text-muted-foreground" />
              <CardTitle>
                {m.admin_automation_job_events_title({
                  count: filteredEvents.length,
                })}
              </CardTitle>
            </div>
            {selectedHostId ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSelectedHostId(null)}
              >
                {m.admin_automation_job_events_show_all()}
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardPanel>
          <pre className="max-h-96 overflow-auto rounded-md bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">
            {filteredEvents.length === 0
              ? m.admin_automation_job_events_waiting()
              : filteredEvents
                  .map(
                    (e) =>
                      `[#${e.seq}] ${e.taskName ? `[${e.taskName}] ` : ""}${e.stdout || e.eventType}`,
                  )
                  .join("\n")}
          </pre>
        </CardPanel>
      </Card>
    </div>
  );
}
