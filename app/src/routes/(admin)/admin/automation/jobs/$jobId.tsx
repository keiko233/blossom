import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RefreshCwIcon, SquareIcon, TerminalIcon } from "lucide-react";
import type React from "react";
import { useEffect, useState } from "react";

import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import {
  AUTOMATION_JOBS_QUERY_KEY,
  cancelAutomationJob,
  getAutomationJobDetail,
  retryFailedAutomationHosts,
} from "@/query/automation";

export const Route = createFileRoute("/(admin)/admin/automation/jobs/$jobId")({
  staticData: {
    crumb: () => "Job Detail",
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

function hostBadgeVariant(
  status: string,
): "default" | "secondary" | "success" | "destructive" {
  if (status === "ok" || status === "changed") return "success";
  if (status === "failed" || status === "unreachable") return "destructive";
  if (status === "running") return "default";
  return "secondary";
}

function AutomationJobDetailPage(): React.ReactElement {
  const { jobId } = Route.useParams();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [liveEvents, setLiveEvents] = useState<LiveEventItem[]>([]);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);

  const detailQueryKey = [...AUTOMATION_JOBS_QUERY_KEY, jobId] as const;
  const { data, isPending } = useQuery({
    queryKey: detailQueryKey,
    queryFn: () => getAutomationJobDetail({ data: { id: jobId } }),
    refetchInterval: (query) => {
      const status = query.state.data?.job.status;
      return status === "queued" || status === "running" ? 4000 : false;
    },
  });

  useEffect(() => {
    setLiveEvents([]);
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
    return () => {
      es.close();
    };
  }, [jobId, queryClient]);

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

  if (isPending || !data) {
    return (
      <WorkspaceViewport scrollId="automation-job-detail">
        <div className="p-6 text-sm text-muted-foreground">
          Loading job details...
        </div>
      </WorkspaceViewport>
    );
  }

  const { job, hosts, events } = data;
  const mergedEvents: LiveEventItem[] =
    liveEvents.length > events.length
      ? liveEvents
      : events.map((e) => ({
          seq: e.seq,
          serverId: e.serverId,
          eventType: e.eventType,
          taskName: e.taskName,
          stdout: e.stdout,
        }));

  const filteredEvents = selectedHostId
    ? mergedEvents.filter(
        (e) => e.serverId === selectedHostId || e.serverId === null,
      )
    : mergedEvents;

  const hasFailedHosts = hosts.some(
    (h) => h.status === "failed" || h.status === "unreachable",
  );
  const isActive = job.status === "queued" || job.status === "running";

  return (
    <WorkspaceViewport scrollId="automation-job-detail">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-semibold">
                {job.playbookSlug}
                {job.checkMode ? " (Check Mode)" : ""}
              </h1>
              <Badge variant={hostBadgeVariant(job.status)}>{job.status}</Badge>
            </div>
            <p className="font-mono text-xs text-muted-foreground">
              Job {job.id} · {job.summaryMessage ?? "In progress"}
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
                Retry Failed Hosts
              </Button>
            ) : null}
            {isActive ? (
              <Button
                variant="destructive"
                disabled={cancelMutation.isPending}
                onClick={() => cancelMutation.mutate()}
              >
                <SquareIcon className="size-4" />
                Cancel
              </Button>
            ) : null}
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Host × Task Matrix ({hosts.length})</CardTitle>
            <CardDescription>
              Click a host row to filter the live Ansible event stream below.
            </CardDescription>
          </CardHeader>
          <CardPanel className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b text-muted-foreground">
                <tr>
                  <th className="py-2 pr-4">Host</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">OK / Changed / Failed</th>
                  <th className="py-2">Last Task / Error</th>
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
                      <Badge variant={hostBadgeVariant(h.status)}>
                        {h.status}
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
                  Live Event Stream ({filteredEvents.length})
                </CardTitle>
              </div>
              {selectedHostId ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setSelectedHostId(null)}
                >
                  Show All Hosts
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardPanel>
            <pre className="max-h-96 overflow-auto rounded-md bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">
              {filteredEvents.length === 0
                ? "Waiting for ansible-worker events..."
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
    </WorkspaceViewport>
  );
}
