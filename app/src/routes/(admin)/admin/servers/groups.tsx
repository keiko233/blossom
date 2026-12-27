import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { FolderTreeIcon, PlusIcon, Trash2Icon } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { m } from "@/paraglide/messages";
import {
  createHostGroup,
  deleteHostGroup,
  HOST_GROUPS_QUERY_KEY,
  listHostGroups,
  setHostGroupMembers,
} from "@/query/host-groups";
import { listServers, SERVERS_QUERY_KEY } from "@/query/servers";

export const Route = createFileRoute("/(admin)/admin/servers/groups")({
  staticData: {
    crumb: () => m.admin_proxies_servers_groups_crumb(),
  },
  component: HostGroupsPage,
});

function HostGroupsPage(): React.ReactElement {
  const queryClient = useQueryClient();
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data: groups = [], isPending } = useQuery({
    queryKey: HOST_GROUPS_QUERY_KEY,
    queryFn: () => listHostGroups(),
  });
  const { data: servers = [] } = useQuery({
    queryKey: SERVERS_QUERY_KEY,
    queryFn: () => listServers(),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      createHostGroup({
        data: {
          slug: slug.trim(),
          name: name.trim(),
          description: description.trim() || null,
          variablesJson: {},
        },
      }),
    onSuccess: (created) => {
      setSlug("");
      setName("");
      setDescription("");
      setError(null);
      setSelectedGroupId(created.id);
      void queryClient.invalidateQueries({ queryKey: HOST_GROUPS_QUERY_KEY });
    },
    onError: (err) => {
      setError(
        err instanceof Error
          ? err.message
          : m.admin_proxies_servers_groups_create_failed(),
      );
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteHostGroup({ data: { id } }),
    onSuccess: (_res, id) => {
      if (selectedGroupId === id) setSelectedGroupId(null);
      void queryClient.invalidateQueries({ queryKey: HOST_GROUPS_QUERY_KEY });
    },
  });

  const membersMutation = useMutation({
    mutationFn: (payload: { groupId: string; serverIds: string[] }) =>
      setHostGroupMembers({ data: payload }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: HOST_GROUPS_QUERY_KEY });
    },
  });

  const selectedGroup = groups.find((g) => g.id === selectedGroupId) ?? null;

  const toggleMember = (serverId: string) => {
    if (!selectedGroup) return;
    const exists = selectedGroup.serverIds.includes(serverId);
    const next = exists
      ? selectedGroup.serverIds.filter((id) => id !== serverId)
      : [...selectedGroup.serverIds, serverId];
    membersMutation.mutate({ groupId: selectedGroup.id, serverIds: next });
  };

  return (
    <WorkspaceViewport scrollId="host-groups">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
        <div className="flex items-center gap-2">
          <FolderTreeIcon className="size-5 text-muted-foreground" />
          <div>
            <h1 className="text-xl font-semibold">
              {m.admin_proxies_servers_groups_title()}
            </h1>
            <p className="text-sm text-muted-foreground">
              {m.admin_proxies_servers_groups_description()}
            </p>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>
              {m.admin_proxies_servers_groups_create_title()}
            </CardTitle>
            <CardDescription>
              {m.admin_proxies_servers_groups_create_desc_prefix()}{" "}
              <code>prod_tokyo</code>{" "}
              {m.admin_proxies_servers_groups_create_desc_or()}{" "}
              <code>edge_jp</code>).
            </CardDescription>
          </CardHeader>
          <CardPanel>
            <form
              className="grid gap-4 sm:grid-cols-3"
              onSubmit={(e) => {
                e.preventDefault();
                createMutation.mutate();
              }}
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="hg-slug">
                  {m.admin_proxies_servers_groups_field_slug()}
                </Label>
                <Input
                  id="hg-slug"
                  placeholder="prod_tokyo"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  required
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="hg-name">
                  {m.admin_proxies_servers_groups_field_name()}
                </Label>
                <Input
                  id="hg-name"
                  placeholder={m.admin_proxies_servers_groups_field_name_placeholder()}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="hg-desc">
                  {m.admin_proxies_servers_groups_field_description()}
                </Label>
                <Input
                  id="hg-desc"
                  placeholder={m.admin_proxies_servers_groups_field_description_placeholder()}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
              <div className="flex items-center gap-3 sm:col-span-3">
                <Button type="submit" disabled={createMutation.isPending}>
                  <PlusIcon className="size-4" />
                  {m.admin_proxies_servers_groups_create_submit()}
                </Button>
                {error ? (
                  <span className="text-sm text-destructive">{error}</span>
                ) : null}
              </div>
            </form>
          </CardPanel>
        </Card>

        <div className="grid gap-6 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>
                {m.admin_proxies_servers_groups_list_title({
                  count: groups.length,
                })}
              </CardTitle>
            </CardHeader>
            <CardPanel className="flex flex-col gap-2">
              {isPending ? (
                <p className="text-sm text-muted-foreground">
                  {m.admin_proxies_servers_groups_loading()}
                </p>
              ) : groups.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {m.admin_proxies_servers_groups_empty()}
                </p>
              ) : (
                groups.map((group) => (
                  <div
                    key={group.id}
                    className={`flex items-center justify-between rounded-md border p-3 ${
                      selectedGroupId === group.id
                        ? "border-primary bg-muted/40"
                        : ""
                    }`}
                  >
                    <button
                      type="button"
                      className="flex flex-1 flex-col text-left"
                      onClick={() => setSelectedGroupId(group.id)}
                    >
                      <span className="font-medium">{group.name}</span>
                      <span className="font-mono text-xs text-muted-foreground">
                        [{group.slug}] ·{" "}
                        {m.admin_proxies_servers_groups_hosts_count({
                          count: group.serverIds.length,
                        })}
                      </span>
                    </button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={m.admin_proxies_servers_groups_delete_aria({
                        name: group.name,
                      })}
                      onClick={() => deleteMutation.mutate(group.id)}
                    >
                      <Trash2Icon className="size-4" />
                    </Button>
                  </div>
                ))
              )}
            </CardPanel>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>
                {selectedGroup
                  ? m.admin_proxies_servers_groups_members_selected_title({
                      name: selectedGroup.name,
                    })
                  : m.admin_proxies_servers_groups_members_title()}
              </CardTitle>
              <CardDescription>
                {selectedGroup
                  ? m.admin_proxies_servers_groups_members_desc_selected()
                  : m.admin_proxies_servers_groups_members_desc_empty()}
              </CardDescription>
            </CardHeader>
            <CardPanel className="flex flex-col gap-2">
              {selectedGroup ? (
                servers.map((host) => {
                  const member = selectedGroup.serverIds.includes(host.id);
                  return (
                    <label
                      key={host.id}
                      className="flex cursor-pointer items-center justify-between rounded-md border px-3 py-2 text-sm"
                    >
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={member}
                          onChange={() => toggleMember(host.id)}
                        />
                        <span className="font-medium">{host.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {host.address}
                        </span>
                      </span>
                      <Badge
                        variant={host.proxyEnabled ? "default" : "secondary"}
                      >
                        {host.proxyEnabled
                          ? m.admin_proxies_servers_host_mode_proxy_ssh()
                          : m.admin_proxies_servers_host_mode_ssh_only()}
                      </Badge>
                    </label>
                  );
                })
              ) : (
                <p className="text-sm text-muted-foreground">
                  {m.admin_proxies_servers_groups_no_selection()}
                </p>
              )}
            </CardPanel>
          </Card>
        </div>
      </div>
    </WorkspaceViewport>
  );
}
