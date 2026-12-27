import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { RotateCcwIcon } from "lucide-react";
import type React from "react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { m } from "@/paraglide/messages";
import { triggerHostProxyRebuild } from "@/query/automation";

export interface HostRebuildCardProps {
  serverId: string;
  serverName: string;
}

const TARGET_DISTROS = ["debian-12", "ubuntu-24.04", "alpine-3.20"] as const;
type TargetDistro = (typeof TARGET_DISTROS)[number];

/**
 * One-click destructive rebuild pipeline card: triggers `rebuild-proxy-host`
 * (reinstall OS -> baseline hardening -> deploy & enroll `server-agent`) and
 * navigates to the live Automation job matrix.
 */
export function HostRebuildCard({
  serverId,
  serverName,
}: HostRebuildCardProps): React.ReactElement {
  const navigate = useNavigate();
  const [targetDistro, setTargetDistro] = useState<TargetDistro>("debian-12");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rebuildMutation = useMutation({
    mutationFn: () => {
      if (!confirmed) {
        throw new Error(m.admin_proxies_servers_rebuild_confirm_required());
      }
      return triggerHostProxyRebuild({
        data: {
          serverId,
          targetDistro,
          confirmDestructiveReinstall: true as const,
        },
      });
    },
    onSuccess: (created) => {
      setError(null);
      void navigate({
        to: "/admin/automation/jobs/$jobId",
        params: { jobId: created.id },
      });
    },
    onError: (err) => {
      setError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_rebuild_failed(),
      );
    },
  });

  return (
    <Card>
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm font-semibold">
          {m.admin_proxies_servers_rebuild_title()}
        </CardTitle>
        <CardDescription>
          {m.admin_proxies_servers_rebuild_description({
            playbook: "rebuild-proxy-host",
            server: serverName,
            agent: "server-agent",
          })}
        </CardDescription>
      </CardHeader>
      <CardPanel className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`rebuild-distro-${serverId}`}>
            {m.admin_proxies_servers_rebuild_distro_label()}
          </Label>
          <select
            id={`rebuild-distro-${serverId}`}
            className="h-9 max-w-xs rounded-md border bg-background px-3 text-sm"
            value={targetDistro}
            onChange={(e) => setTargetDistro(e.target.value as TargetDistro)}
          >
            {TARGET_DISTROS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>

        <Label className="flex cursor-pointer items-center gap-2 text-sm font-normal">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          <span>
            {m.admin_proxies_servers_rebuild_confirm({ server: serverName })}
          </span>
        </Label>

        <div className="flex items-center gap-3">
          <Button
            variant="destructive"
            size="sm"
            loading={rebuildMutation.isPending}
            disabled={!confirmed || rebuildMutation.isPending}
            onClick={() => rebuildMutation.mutate()}
          >
            <RotateCcwIcon className="size-4" />
            {m.admin_proxies_servers_rebuild_submit()}
          </Button>
          {error ? (
            <span className="text-xs text-destructive">{error}</span>
          ) : null}
        </div>
      </CardPanel>
    </Card>
  );
}
