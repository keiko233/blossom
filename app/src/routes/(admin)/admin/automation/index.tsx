import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { PlayIcon, WorkflowIcon } from "lucide-react";
import type React from "react";
import { useState } from "react";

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
import { Label } from "@/components/ui/label";
import {
  AUTOMATION_JOBS_QUERY_KEY,
  AUTOMATION_PLAYBOOKS_QUERY_KEY,
  createAutomationJob,
  listAutomationJobs,
  listAutomationPlaybooks,
} from "@/query/automation";
import { HOST_GROUPS_QUERY_KEY, listHostGroups } from "@/query/host-groups";
import { listServers, SERVERS_QUERY_KEY } from "@/query/servers";

export const Route = createFileRoute("/(admin)/admin/automation/")({
  staticData: {
    crumb: () => "Playbooks & Jobs",
  },
  component: AutomationHubPage,
});

function statusBadgeVariant(
  status: string,
): "default" | "secondary" | "success" | "destructive" {
  if (status === "succeeded") return "success";
  if (status === "failed") return "destructive";
  if (status === "running") return "default";
  return "secondary";
}

function AutomationHubPage(): React.ReactElement {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [selectedPlaybook, setSelectedPlaybook] = useState("onboard-ssh");
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [selectedServerIds, setSelectedServerIds] = useState<string[]>([]);
  const [checkMode, setCheckMode] = useState(true);
  const [runError, setRunError] = useState<string | null>(null);

  const { data: playbooks } = useQuery({
    queryKey: AUTOMATION_PLAYBOOKS_QUERY_KEY,
    queryFn: () => listAutomationPlaybooks(),
  });
  const { data: jobs = [] } = useQuery({
    queryKey: AUTOMATION_JOBS_QUERY_KEY,
    queryFn: () => listAutomationJobs(),
  });
  const { data: groups = [] } = useQuery({
    queryKey: HOST_GROUPS_QUERY_KEY,
    queryFn: () => listHostGroups(),
  });
  const { data: servers = [] } = useQuery({
    queryKey: SERVERS_QUERY_KEY,
    queryFn: () => listServers(),
  });

  const runJobMutation = useMutation({
    mutationFn: () =>
      createAutomationJob({
        data: {
          playbookSlug: selectedPlaybook,
          targetGroupIds: selectedGroupIds,
          targetServerIds: selectedServerIds,
          extraVarsJson: {},
          checkMode,
        },
      }),
    onSuccess: (created) => {
      setRunError(null);
      void queryClient.invalidateQueries({
        queryKey: AUTOMATION_JOBS_QUERY_KEY,
      });
      void navigate({
        to: "/admin/automation/jobs/$jobId",
        params: { jobId: created.id },
      });
    },
    onError: (err) => {
      setRunError(
        err instanceof Error ? err.message : "Failed to dispatch automation job",
      );
    },
  });

  const toggleSelection = (
    list: string[],
    setter: React.Dispatch<React.SetStateAction<string[]>>,
    id: string,
  ) => {
    setter(
      list.includes(id) ? list.filter((x) => x !== id) : [...list, id],
    );
  };

  const allPlaybooks = [
    ...(playbooks?.builtin ?? []).map((p) => ({
      slug: p.slug,
      name: p.name,
      description: p.description,
      source: "builtin" as const,
    })),
    ...(playbooks?.custom ?? []).map((p) => ({
      slug: p.slug,
      name: p.name,
      description: p.description,
      source: "custom" as const,
    })),
  ];

  return (
    <WorkspaceViewport scrollId="automation-hub">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
        <div className="flex items-center gap-2">
          <WorkflowIcon className="size-5 text-muted-foreground" />
          <div>
            <h1 className="text-xl font-semibold">Ansible Automation Hub</h1>
            <p className="text-sm text-muted-foreground">
              Execute built-in or custom Ansible playbooks across host groups
              using short-lived SSH CA certificates.
            </p>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Run Playbook</CardTitle>
            <CardDescription>
              Select a playbook, target host groups or individual hosts, and
              optionally dry-run with Ansible <code>--check</code> mode.
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-4">
            <div className="grid gap-3 md:grid-cols-2">
              {allPlaybooks.map((pb) => (
                <button
                  key={pb.slug}
                  type="button"
                  onClick={() => setSelectedPlaybook(pb.slug)}
                  className={`flex flex-col gap-1 rounded-md border p-3 text-left transition-colors ${
                    selectedPlaybook === pb.slug
                      ? "border-primary bg-muted/40"
                      : "hover:bg-muted/20"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{pb.name}</span>
                    <Badge variant="secondary">{pb.source}</Badge>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {pb.description}
                  </span>
                </button>
              ))}
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="flex flex-col gap-2">
                <span className="text-sm font-medium">
                  Target Host Groups ({selectedGroupIds.length})
                </span>
                <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto rounded-md border p-2">
                  {groups.length === 0 ? (
                    <span className="text-xs text-muted-foreground">
                      No host groups configured yet.
                    </span>
                  ) : (
                    groups.map((g) => (
                      <Label
                        key={g.id}
                        className="flex cursor-pointer items-center gap-2 text-xs font-normal"
                      >
                        <input
                          type="checkbox"
                          checked={selectedGroupIds.includes(g.id)}
                          onChange={() =>
                            toggleSelection(
                              selectedGroupIds,
                              setSelectedGroupIds,
                              g.id,
                            )
                          }
                        />
                        <span className="font-medium">{g.name}</span>
                        <span className="font-mono text-muted-foreground">
                          [{g.slug}] ({g.serverIds.length})
                        </span>
                      </Label>
                    ))
                  )}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-sm font-medium">
                  Target Hosts ({selectedServerIds.length})
                </span>
                <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto rounded-md border p-2">
                  {servers.length === 0 ? (
                    <span className="text-xs text-muted-foreground">
                      No hosts registered yet.
                    </span>
                  ) : (
                    servers.map((s) => (
                      <Label
                        key={s.id}
                        className="flex cursor-pointer items-center gap-2 text-xs font-normal"
                      >
                        <input
                          type="checkbox"
                          checked={selectedServerIds.includes(s.id)}
                          onChange={() =>
                            toggleSelection(
                              selectedServerIds,
                              setSelectedServerIds,
                              s.id,
                            )
                          }
                        />
                        <span className="font-medium">{s.name}</span>
                        <span className="font-mono text-muted-foreground">
                          {s.address}
                        </span>
                      </Label>
                    ))
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <Label className="flex cursor-pointer items-center gap-2 text-sm font-normal">
                <input
                  type="checkbox"
                  checked={checkMode}
                  onChange={(e) => setCheckMode(e.target.checked)}
                />
                <span>
                  Dry-run (<code>--check</code> mode)
                </span>
              </Label>

              <Button
                disabled={
                  runJobMutation.isPending ||
                  (selectedGroupIds.length === 0 &&
                    selectedServerIds.length === 0)
                }
                onClick={() => runJobMutation.mutate()}
              >
                <PlayIcon className="size-4" />
                {checkMode ? "Run Check" : "Execute Playbook"}
              </Button>
            </div>

            {runError ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
                {runError}
              </div>
            ) : null}
          </CardPanel>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Recent Jobs ({jobs.length})</CardTitle>
          </CardHeader>
          <CardPanel className="flex flex-col gap-2">
            {jobs.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No automation jobs executed yet.
              </p>
            ) : (
              jobs.map((job) => (
                <Link
                  key={job.id}
                  to="/admin/automation/jobs/$jobId"
                  params={{ jobId: job.id }}
                  className="flex items-center justify-between rounded-md border px-3 py-2 text-sm hover:bg-muted/30"
                >
                  <div className="flex flex-col">
                    <span className="font-medium">
                      {job.playbookSlug}
                      {job.checkMode ? " (check)" : ""}
                    </span>
                    <span className="font-mono text-xs text-muted-foreground">
                      {job.hosts.length} hosts ·{" "}
                      {new Date(job.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <Badge variant={statusBadgeVariant(job.status)}>
                    {job.status}
                  </Badge>
                </Link>
              ))
            )}
          </CardPanel>
        </Card>
      </div>
    </WorkspaceViewport>
  );
}
