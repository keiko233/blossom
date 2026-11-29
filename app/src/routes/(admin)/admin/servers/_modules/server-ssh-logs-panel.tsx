"use client";

import { useQuery } from "@tanstack/react-query";
import { RefreshCwIcon, ShieldAlertIcon } from "lucide-react";
import type React from "react";
import { useState } from "react";

import {
  WorkbenchBar,
  WorkbenchBody,
  WorkbenchCanvas,
  WorkbenchStatusBar,
} from "@/components/app-shell/workspace";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatLogTime,
  logLevelVariant,
  logLevelVariants,
  padLevel,
} from "@/lib/log-view-format";
import { m } from "@/paraglide/messages";
import type { ServerDTO } from "@/query/servers";
import { querySshJournalFn } from "@/query/ssh-ops";

const UNIT_OPTIONS = [
  {
    value: "",
    label: () => m.server_ssh_logs_unit_all(),
  },
  {
    value: "blossom-agent.service",
    label: () => m.server_ssh_logs_unit_agent(),
  },
  {
    value: "sing-box.service",
    label: () => m.server_ssh_logs_unit_proxy(),
  },
  {
    value: "ssh.service",
    label: () => m.server_ssh_logs_unit_ssh_service(),
  },
  {
    value: "sshd.service",
    label: () => m.server_ssh_logs_unit_sshd_service(),
  },
] as const;

const LEVEL_OPTIONS = [
  { value: "all", label: () => m.server_ssh_logs_level_all() },
  { value: "error", label: () => m.server_ssh_logs_level_error() },
  { value: "warn", label: () => m.server_ssh_logs_level_warn() },
  { value: "info", label: () => m.server_ssh_logs_level_info() },
  { value: "debug", label: () => m.server_ssh_logs_level_debug() },
] as const;

const LEVEL_PRIORITY: Record<
  Exclude<(typeof LEVEL_OPTIONS)[number]["value"], "all">,
  number
> = {
  error: 3,
  warn: 4,
  info: 6,
  debug: 7,
};

type UnitValue = (typeof UNIT_OPTIONS)[number]["value"];
type LevelValue = (typeof LEVEL_OPTIONS)[number]["value"];

export function ServerSshLogsPanel({
  server,
  username,
  sourceSwitcher,
}: {
  server: ServerDTO;
  username: string;
  sourceSwitcher: React.ReactNode;
}): React.ReactElement {
  const [unit, setUnit] = useState<UnitValue>("");
  const [level, setLevel] = useState<LevelValue>("all");
  const journal = useQuery({
    queryKey: ["admin", "ssh-journal", server.id, unit, level],
    queryFn: () =>
      querySshJournalFn({
        data: {
          serverId: server.id,
          query: {
            units: unit ? [unit] : [],
            ...(level === "all"
              ? {}
              : { priorityAtMost: LEVEL_PRIORITY[level] }),
            limit: 200,
          },
        },
      }),
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const records = journal.data?.records ?? [];
  const unitItems = UNIT_OPTIONS.map((option) => ({
    value: option.value,
    label: option.label(),
  }));
  const levelItems = LEVEL_OPTIONS.map((option) => ({
    value: option.value,
    label: option.label(),
  }));

  return (
    <section
      data-slot="server-ssh-logs-panel"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      aria-label={m.server_ssh_logs_title()}
    >
      <WorkbenchBar data-slot="ssh-logs-toolbar">
        {sourceSwitcher}
        <Separator
          orientation="vertical"
          className="mx-1 my-auto h-4"
          aria-hidden="true"
        />
        <Select
          items={unitItems}
          value={unit}
          onValueChange={(value) => {
            const next = UNIT_OPTIONS.find((option) => option.value === value);
            if (next) setUnit(next.value);
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-44"
            aria-label={m.server_ssh_logs_unit_label()}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {UNIT_OPTIONS.map((option) => (
              <SelectItem key={option.value || "all"} value={option.value}>
                {option.label()}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          items={levelItems}
          value={level}
          onValueChange={(value) => {
            const next = LEVEL_OPTIONS.find((option) => option.value === value);
            if (next) setLevel(next.value);
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-32"
            aria-label={m.server_ssh_logs_level_label()}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {LEVEL_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label()}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button
          size="xs"
          variant="outline"
          className="ms-auto"
          loading={journal.isFetching}
          onClick={() => void journal.refetch()}
        >
          <RefreshCwIcon aria-hidden />
          <span className="max-lg:sr-only">{m.server_ssh_logs_refresh()}</span>
        </Button>
      </WorkbenchBar>

      <WorkbenchBody className="flex-col">
        <WorkbenchCanvas className="flex flex-col">
          {journal.isPending ? (
            <div
              role="status"
              aria-busy="true"
              className="flex flex-1 flex-col gap-2 overflow-hidden p-2 font-mono"
            >
              <span className="sr-only">{m.server_ssh_logs_loading()}</span>
              {Array.from({ length: 16 }, (_, row) => (
                <Skeleton
                  key={row}
                  className={
                    row % 3 === 0
                      ? "h-3 w-4/5"
                      : row % 3 === 1
                        ? "h-3 w-full"
                        : "h-3 w-3/5"
                  }
                />
              ))}
            </div>
          ) : journal.isError ? (
            <Empty className="p-6">
              <ShieldAlertIcon aria-hidden />
              <EmptyHeader>
                <EmptyTitle className="text-base">
                  {m.server_ssh_logs_error_title()}
                </EmptyTitle>
                <EmptyDescription>
                  {m.server_ssh_logs_error_description()}
                </EmptyDescription>
              </EmptyHeader>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void journal.refetch()}
              >
                {m.server_ssh_logs_retry()}
              </Button>
            </Empty>
          ) : records.length === 0 ? (
            <Empty className="p-6">
              <EmptyHeader>
                <EmptyTitle className="text-base">
                  {m.server_ssh_logs_empty_title()}
                </EmptyTitle>
                <EmptyDescription>
                  {m.server_ssh_logs_empty_description()}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ol
              aria-label={m.server_ssh_logs_title()}
              className="h-full overflow-auto bg-background font-mono text-xs"
            >
              {records.map((record) => (
                <li
                  key={record.cursor}
                  className="grid grid-cols-[8.5rem_3.75rem_minmax(0,1fr)] gap-2 border-b px-2 py-1.5 last:border-b-0"
                >
                  <span className="text-muted-foreground tabular-nums">
                    {formatLogTime(record.time)}
                  </span>
                  <span
                    className={logLevelVariants({
                      level: logLevelVariant(record.level),
                    })}
                  >
                    {padLevel(record.level)}
                  </span>
                  <span className="min-w-0">
                    <span className="me-2 text-muted-foreground">
                      {record.unit ?? record.identifier ?? "—"}
                      {record.pid === null ? "" : `[${record.pid}]`}
                    </span>
                    <span className="break-words whitespace-pre-wrap">
                      {record.text}
                    </span>
                    {record.truncated ? (
                      <span className="ms-2 rounded-sm bg-warning/16 px-1 text-[0.6875rem] text-warning-foreground">
                        {m.server_ssh_logs_truncated()}
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </WorkbenchCanvas>
      </WorkbenchBody>

      <WorkbenchStatusBar data-slot="ssh-logs-status-bar">
        <span className="shrink-0 tabular-nums">
          {m.server_ssh_logs_records({ count: records.length })}
        </span>
        <span className="shrink-0 text-muted-foreground">
          {m.server_ssh_logs_manual_note()}
        </span>
        <span className="min-w-0 truncate text-muted-foreground">
          {m.server_ssh_logs_description({ user: username })}
        </span>
      </WorkbenchStatusBar>
    </section>
  );
}
