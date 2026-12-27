import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { CalendarClockIcon, PlusIcon, Trash2Icon } from "lucide-react";
import type React from "react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { m } from "@/paraglide/messages";
import {
  AUTOMATION_SCHEDULES_QUERY_KEY,
  createAutomationSchedule,
  deleteAutomationSchedule,
  listAutomationSchedules,
  toggleAutomationSchedule,
} from "@/query/automation";
import { HOST_GROUPS_QUERY_KEY, listHostGroups } from "@/query/host-groups";

export const Route = createFileRoute("/(admin)/admin/automation/schedules")({
  staticData: {
    crumb: () => m.admin_automation_section_schedules(),
  },
  component: AutomationSchedulesPage,
});

function AutomationSchedulesPage(): React.ReactElement {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [playbookSlug, setPlaybookSlug] = useState("os-upgrade-reboot");
  const [cronExpression, setCronExpression] = useState("0 4 * * 0");
  const [groupId, setGroupId] = useState("");
  const [error, setError] = useState<string | null>(null);

  const { data: schedules = [] } = useQuery({
    queryKey: AUTOMATION_SCHEDULES_QUERY_KEY,
    queryFn: () => listAutomationSchedules(),
  });
  const { data: groups = [] } = useQuery({
    queryKey: HOST_GROUPS_QUERY_KEY,
    queryFn: () => listHostGroups(),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      createAutomationSchedule({
        data: {
          name: name.trim(),
          playbookSlug,
          cronExpression: cronExpression.trim(),
          targetGroupIds: groupId ? [groupId] : [],
          targetServerIds: [],
          extraVarsJson: {},
          enabled: true,
        },
      }),
    onSuccess: () => {
      setName("");
      setError(null);
      void queryClient.invalidateQueries({
        queryKey: AUTOMATION_SCHEDULES_QUERY_KEY,
      });
    },
    onError: (err) => {
      setError(
        err instanceof Error
          ? err.message
          : m.admin_automation_schedules_create_error(),
      );
    },
  });

  const toggleMutation = useMutation({
    mutationFn: (payload: { id: string; enabled: boolean }) =>
      toggleAutomationSchedule({ data: payload }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: AUTOMATION_SCHEDULES_QUERY_KEY,
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteAutomationSchedule({ data: { id } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: AUTOMATION_SCHEDULES_QUERY_KEY,
      });
    },
  });

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
      <div className="flex items-center gap-2">
        <CalendarClockIcon className="size-5 text-muted-foreground" />
        <div>
          <h1 className="text-xl font-semibold">
            {m.admin_automation_schedules_title()}
          </h1>
          <p className="text-sm text-muted-foreground">
            {m.admin_automation_schedules_description()}
          </p>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{m.admin_automation_schedules_create_title()}</CardTitle>
          <CardDescription>
            {m.admin_automation_schedules_create_description_prefix()}{" "}
            <code>0 4 * * 0</code>{" "}
            {m.admin_automation_schedules_create_description_suffix()}
          </CardDescription>
        </CardHeader>
        <CardPanel>
          <form
            className="grid gap-4 sm:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              createMutation.mutate();
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sched-name">
                {m.admin_automation_schedules_field_name()}
              </Label>
              <Input
                id="sched-name"
                placeholder={m.admin_automation_schedules_field_name_placeholder()}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sched-playbook">
                {m.admin_automation_schedules_field_playbook()}
              </Label>
              <Input
                id="sched-playbook"
                value={playbookSlug}
                onChange={(e) => setPlaybookSlug(e.target.value)}
                required
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sched-cron">
                {m.admin_automation_schedules_field_cron()}
              </Label>
              <Input
                id="sched-cron"
                value={cronExpression}
                onChange={(e) => setCronExpression(e.target.value)}
                required
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sched-group">
                {m.admin_automation_schedules_field_group()}
              </Label>
              <select
                id="sched-group"
                className="h-9 rounded-md border bg-background px-3 text-sm"
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                required
              >
                <option value="">
                  {m.admin_automation_schedules_field_group_placeholder()}
                </option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name} [{g.slug}]
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-3 sm:col-span-2">
              <Button type="submit" disabled={createMutation.isPending}>
                <PlusIcon className="size-4" />
                {m.admin_automation_schedules_create_submit()}
              </Button>
              {error ? (
                <span className="text-sm text-destructive">{error}</span>
              ) : null}
            </div>
          </form>
        </CardPanel>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            {m.admin_automation_schedules_list_title({
              count: schedules.length,
            })}
          </CardTitle>
        </CardHeader>
        <CardPanel className="flex flex-col gap-2">
          {schedules.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {m.admin_automation_schedules_empty()}
            </p>
          ) : (
            schedules.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"
              >
                <div>
                  <div className="font-medium">{s.name}</div>
                  <div className="font-mono text-xs text-muted-foreground">
                    {s.playbookSlug} · {s.cronExpression}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant={s.enabled ? "success" : "secondary"}>
                    {s.enabled
                      ? m.admin_automation_schedules_status_enabled()
                      : m.admin_automation_schedules_status_paused()}
                  </Badge>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      toggleMutation.mutate({ id: s.id, enabled: !s.enabled })
                    }
                  >
                    {s.enabled
                      ? m.admin_automation_schedules_action_pause()
                      : m.admin_automation_schedules_action_enable()}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={m.admin_automation_schedules_delete_aria({
                      name: s.name,
                    })}
                    onClick={() => deleteMutation.mutate(s.id)}
                  >
                    <Trash2Icon className="size-4" />
                  </Button>
                </div>
              </div>
            ))
          )}
        </CardPanel>
      </Card>
    </div>
  );
}
