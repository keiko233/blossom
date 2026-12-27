import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  CopyIcon,
  EllipsisIcon,
  PlusIcon,
  RefreshCwIcon,
  ScrollTextIcon,
} from "lucide-react";
import type React from "react";
import { useState } from "react";

import {
  PageContent,
  PageHeader,
  PageHeaderActions,
  PageHeaderTitle,
} from "@/components/app-shell/page-header";
import {
  KeyValueGridSkeleton,
  TableSkeleton,
} from "@/components/app-shell/skeletons";
import {
  SubscriptionQuotaUsage,
  SubscriptionStatusBadge,
  SubscriptionTrafficTable,
} from "@/components/subscriptions";
import { TrafficTrend } from "@/components/traffic-trend";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { Confirm } from "@/components/ui/confirm";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import type { SubscriptionStatus } from "@/db/plan-schema";
import { m } from "@/paraglide/messages";
import { ADMIN_AUDIT_QUERY_KEY } from "@/query/admin-audit";
import {
  createSubscription,
  deleteSubscription,
  refreshSubscriptionToken,
  resetSubscriptionCredentials,
  updateSubscription,
} from "@/query/subscriptions";
import { getUserDetail, USERS_QUERY_KEY } from "@/query/users";

import { AccessLogDialog } from "./_modules/access-log-dialog";
import { AssignPlanDialog } from "./_modules/assign-plan-dialog";
import { CredentialDialog } from "./_modules/credential-dialog";
import { EditSubscriptionDialog } from "./_modules/edit-subscription-dialog";
import { SubscriptionLinkDialog } from "./_modules/subscription-link-dialog";
import { useUserActions } from "./_modules/use-user-actions";
import { UserAccounts } from "./_modules/user-accounts";
import { UserActivity } from "./_modules/user-activity";
import { UserNotes } from "./_modules/user-notes";
import { UserSessions } from "./_modules/user-sessions";

export const Route = createFileRoute("/(admin)/admin/access/users/$userId")({
  staticData: {
    crumb: () => m.admin_users_detail_title(),
  },
  component: RouteComponent,
});

function RouteComponent(): React.ReactElement {
  const { userId } = Route.useParams();
  const { user: currentUser } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [copyingSubscriptionId, setCopyingSubscriptionId] = useState<
    string | null
  >(null);

  const detailQueryKey = [...USERS_QUERY_KEY, userId] as const;
  const { data: detail, isPending } = useQuery({
    queryKey: detailQueryKey,
    queryFn: () => getUserDetail({ data: { id: userId } }),
  });

  // Prefix-invalidating the list key refreshes this detail query too; every
  // mutation here also adds an audit entry, so the activity feed reloads.
  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: USERS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ADMIN_AUDIT_QUERY_KEY }),
    ]);
  };

  const actions = useUserActions(invalidate);

  const onError = () => {
    toastManager.add({ type: "error", title: m.admin_users_toast_error() });
  };

  const assignMutation = useMutation({
    mutationFn: (planId: string) =>
      createSubscription({ data: { userId, planId } }),
    onSuccess: async () => {
      await invalidate();
      toastManager.add({
        type: "success",
        title: m.admin_users_subs_toast_created(),
      });
    },
    onError,
  });

  const updateMutation = useMutation({
    mutationFn: (input: {
      id: string;
      status: SubscriptionStatus;
      expiresAt: string;
    }) => updateSubscription({ data: input }),
    onSuccess: async () => {
      await invalidate();
      toastManager.add({
        type: "success",
        title: m.admin_users_subs_toast_updated(),
      });
    },
    onError,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteSubscription({ data: { id } }),
    onSuccess: async () => {
      await invalidate();
      toastManager.add({
        type: "success",
        title: m.admin_users_subs_toast_deleted(),
      });
    },
    onError,
  });

  const resetMutation = useMutation({
    mutationFn: (id: string) => resetSubscriptionCredentials({ data: { id } }),
    onSuccess: async () => {
      await invalidate();
      toastManager.add({
        type: "success",
        title: m.admin_users_subs_toast_reset(),
      });
    },
    onError,
  });

  const refreshLinkMutation = useMutation({
    mutationFn: (id: string) => refreshSubscriptionToken({ data: { id } }),
    onSuccess: async () => {
      await invalidate();
      toastManager.add({
        type: "success",
        title: m.admin_users_subs_toast_link_refreshed(),
      });
    },
    onError,
  });

  const requestAssign = async () => {
    await AssignPlanDialog.call({
      onAssign: (planId) => assignMutation.mutateAsync(planId),
    });
  };

  const requestEdit = async (sub: {
    id: string;
    status: SubscriptionStatus;
    expiresAt: Date;
  }) => {
    await EditSubscriptionDialog.call({
      status: sub.status,
      expiresAt: sub.expiresAt,
      onSave: (result) => updateMutation.mutateAsync({ id: sub.id, ...result }),
    });
  };

  const requestDelete = async (subscriptionId: string) => {
    await Confirm.call({
      title: m.admin_users_subs_delete_title(),
      description: m.admin_users_subs_delete_description(),
      confirmLabel: m.admin_users_subs_action_delete(),
      cancelLabel: m.admin_users_form_cancel(),
      destructive: true,
      onConfirm: () => deleteMutation.mutateAsync(subscriptionId),
    });
  };

  const requestReset = async (subscriptionId: string) => {
    let credentials:
      | { credentialUuid: string; credentialPassword: string }
      | undefined;
    await Confirm.call({
      title: m.admin_users_subs_reset_title(),
      description: m.admin_users_subs_reset_description(),
      confirmLabel: m.admin_users_subs_action_reset_credentials(),
      cancelLabel: m.admin_users_form_cancel(),
      destructive: true,
      onConfirm: async () => {
        credentials = await resetMutation.mutateAsync(subscriptionId);
      },
    });
    if (credentials) {
      await CredentialDialog.call({
        uuid: credentials.credentialUuid,
        password: credentials.credentialPassword,
      });
    }
  };

  const requestCopyLink = async (sub: { id: string; token: string }) => {
    setCopyingSubscriptionId(sub.id);
    const url = `${window.location.origin}/api/sub/${sub.token}`;
    try {
      await navigator.clipboard.writeText(url);
      toastManager.add({
        type: "success",
        title: m.admin_users_subs_link_copied(),
      });
    } finally {
      setCopyingSubscriptionId(null);
    }
  };

  const requestRefreshLink = async (subscriptionId: string) => {
    let token: string | undefined;
    await Confirm.call({
      title: m.admin_users_subs_refresh_link_title(),
      description: m.admin_users_subs_refresh_link_description(),
      confirmLabel: m.admin_users_subs_action_refresh_link(),
      cancelLabel: m.admin_users_form_cancel(),
      destructive: true,
      onConfirm: async () => {
        const row = await refreshLinkMutation.mutateAsync(subscriptionId);
        token = row.token;
      },
    });
    if (token) {
      await SubscriptionLinkDialog.call({
        url: `${window.location.origin}/api/sub/${token}`,
      });
    }
  };

  const viewAccessLogs = async (subscriptionId: string) => {
    await AccessLogDialog.call({
      subjectType: "subscription",
      subjectId: subscriptionId,
    });
  };

  const requestDeleteUser = async (target: {
    id: string;
    name: string;
    role: string | null;
  }) => {
    if (await actions.requestDelete(target)) {
      await navigate({ to: "/admin/access/users" });
    }
  };

  if (isPending || !detail) {
    return (
      <div className="flex min-w-0 flex-col [--page-toolbar-h:0rem]">
        <PageHeader>
          <Skeleton className="h-5 w-48" />
        </PageHeader>
        <PageContent>
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
            <div className="flex flex-col gap-6">
              <Card className="min-w-0 overflow-hidden">
                <CardHeader className="border-b py-4">
                  <Skeleton className="h-4 w-36" />
                </CardHeader>
                <CardPanel className="p-0">
                  <TableSkeleton columns={5} rows={3} />
                </CardPanel>
              </Card>
              <Card className="min-w-0">
                <CardHeader className="border-b py-4">
                  <Skeleton className="h-4 w-36" />
                </CardHeader>
                <CardPanel>
                  <KeyValueGridSkeleton items={6} columns={3} />
                </CardPanel>
              </Card>
              <Card className="min-w-0 overflow-hidden">
                <CardHeader className="border-b py-4">
                  <Skeleton className="h-4 w-36" />
                </CardHeader>
                <CardPanel className="p-0">
                  <TableSkeleton columns={4} rows={6} />
                </CardPanel>
              </Card>
            </div>
            <div className="flex flex-col gap-6">
              <Card className="min-w-0">
                <CardHeader className="border-b py-4">
                  <Skeleton className="h-4 w-32" />
                </CardHeader>
                <CardPanel>
                  <KeyValueGridSkeleton items={4} />
                </CardPanel>
              </Card>
              <Card className="min-w-0 overflow-hidden">
                <CardHeader className="border-b py-4">
                  <Skeleton className="h-4 w-32" />
                </CardHeader>
                <CardPanel className="p-0">
                  <TableSkeleton columns={3} rows={4} />
                </CardPanel>
              </Card>
            </div>
          </div>
        </PageContent>
      </div>
    );
  }

  const { user, subscriptions, traffic, accounts } = detail;
  const isSelf = user.id === currentUser.id;

  return (
    <div className="flex min-w-0 flex-col [--page-toolbar-h:0rem]">
      <PageHeader>
        <div className="flex min-w-0 items-center gap-3">
          <Button
            variant="ghost"
            size="icon"
            aria-label={m.admin_users_action_view()}
            render={<Link to="/admin/access/users" />}
          >
            <ArrowLeftIcon />
          </Button>
          <Avatar className="size-8">
            {user.image ? <AvatarImage src={user.image} /> : null}
            <AvatarFallback>
              {user.name.slice(0, 2).toUpperCase()}
            </AvatarFallback>
          </Avatar>
          <div className="flex min-w-0 flex-col">
            <div className="flex min-w-0 items-center gap-2">
              <PageHeaderTitle>{user.name}</PageHeaderTitle>
              {user.role === "admin" ? (
                <Badge>{m.admin_users_role_admin()}</Badge>
              ) : null}
              {user.banned ? (
                <Badge variant="outline">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-destructive"
                  />
                  {m.admin_users_status_banned()}
                </Badge>
              ) : null}
            </div>
            <span className="truncate text-xs text-muted-foreground">
              {user.email}
            </span>
          </div>
        </div>
        <PageHeaderActions>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  loading={actions.pendingUserId === user.id}
                  size="icon"
                  variant="ghost"
                />
              }
              aria-label={m.common_table_actions()}
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => void actions.requestEdit(user)}>
                {m.admin_users_action_edit()}
              </MenuItem>
              <MenuItem onClick={() => void actions.requestSetPassword(user)}>
                {m.admin_users_action_set_password()}
              </MenuItem>
              <MenuItem onClick={() => actions.sendSignInLink(user)}>
                {m.admin_users_action_send_link()}
              </MenuItem>
              {isSelf ? null : (
                <>
                  <MenuItem onClick={() => actions.toggleRole(user)}>
                    {user.role === "admin"
                      ? m.admin_users_action_make_user()
                      : m.admin_users_action_make_admin()}
                  </MenuItem>
                  {user.role === "admin" ? null : (
                    <MenuItem
                      onClick={() => void actions.requestImpersonate(user)}
                    >
                      {m.admin_users_action_impersonate()}
                    </MenuItem>
                  )}
                  <MenuSeparator />
                  {user.banned ? (
                    <MenuItem onClick={() => actions.unban(user)}>
                      {m.admin_users_action_unban()}
                    </MenuItem>
                  ) : (
                    <MenuItem
                      variant="destructive"
                      onClick={() => void actions.requestBan(user)}
                    >
                      {m.admin_users_action_ban()}
                    </MenuItem>
                  )}
                  <MenuItem
                    variant="destructive"
                    onClick={() => void requestDeleteUser(user)}
                  >
                    {m.admin_users_action_delete()}
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </Menu>
        </PageHeaderActions>
      </PageHeader>

      <PageContent>
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
          <div className="flex min-w-0 flex-col gap-8">
            {/* Subscriptions */}
            <Card className="min-w-0 overflow-hidden" render={<section />}>
              <CardHeader className="border-b py-4">
                <CardTitle className="text-sm font-semibold">
                  {m.admin_users_subs_title()}
                </CardTitle>
                <CardAction className="self-center">
                  <Button
                    loading={assignMutation.isPending}
                    size="sm"
                    onClick={() => void requestAssign()}
                  >
                    <PlusIcon />
                    {m.admin_users_subs_assign()}
                  </Button>
                </CardAction>
              </CardHeader>
              {subscriptions.length > 0 ? (
                <CardPanel className="p-0">
                  <Table className="[&_td:first-child]:ps-6 [&_td:last-child]:pe-6 [&_th:first-child]:ps-6 [&_th:last-child]:pe-6">
                    <TableHeader>
                      <TableRow>
                        <TableHead>{m.admin_users_subs_col_plan()}</TableHead>
                        <TableHead>{m.admin_users_subs_col_status()}</TableHead>
                        <TableHead>{m.admin_users_subs_col_period()}</TableHead>
                        <TableHead>
                          {m.admin_users_subs_col_traffic()}
                        </TableHead>
                        <TableHead>
                          <span className="sr-only">
                            {m.common_table_actions()}
                          </span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {subscriptions.map(({ subscription: sub, planName }) => (
                        <TableRow key={sub.id}>
                          <TableCell className="font-medium">
                            {planName}
                          </TableCell>
                          <TableCell>
                            <SubscriptionStatusBadge status={sub.status} />
                          </TableCell>
                          <TableCell>
                            <span className="text-xs text-muted-foreground">
                              {new Date(sub.startedAt).toLocaleDateString()} –{" "}
                              {new Date(sub.expiresAt).toLocaleDateString()}
                            </span>
                          </TableCell>
                          <TableCell>
                            <SubscriptionQuotaUsage
                              trafficQuotaBytes={sub.trafficQuotaBytes}
                              trafficUsedBytes={sub.trafficUsedBytes}
                            />
                          </TableCell>
                          <TableCell>
                            <div className="flex justify-end">
                              <Menu>
                                <MenuTrigger
                                  render={
                                    <Button
                                      loading={
                                        (updateMutation.isPending &&
                                          updateMutation.variables?.id ===
                                            sub.id) ||
                                        (deleteMutation.isPending &&
                                          deleteMutation.variables ===
                                            sub.id) ||
                                        (resetMutation.isPending &&
                                          resetMutation.variables === sub.id) ||
                                        (refreshLinkMutation.isPending &&
                                          refreshLinkMutation.variables ===
                                            sub.id) ||
                                        copyingSubscriptionId === sub.id
                                      }
                                      size="icon"
                                      variant="ghost"
                                    />
                                  }
                                  aria-label={m.common_table_actions()}
                                >
                                  <EllipsisIcon />
                                </MenuTrigger>
                                <MenuPopup align="end">
                                  <MenuItem
                                    onClick={() =>
                                      void CredentialDialog.call({
                                        uuid: sub.credentialUuid,
                                        password: sub.credentialPassword,
                                      })
                                    }
                                  >
                                    {m.admin_users_subs_action_credentials()}
                                  </MenuItem>
                                  <MenuItem
                                    onClick={() => void requestReset(sub.id)}
                                  >
                                    {m.admin_users_subs_action_reset_credentials()}
                                  </MenuItem>
                                  <MenuSeparator />
                                  <MenuItem
                                    onClick={() => void requestCopyLink(sub)}
                                  >
                                    <span className="flex items-center gap-2">
                                      <CopyIcon className="size-4" />
                                      {m.admin_users_subs_action_copy_link()}
                                    </span>
                                  </MenuItem>
                                  <MenuItem
                                    onClick={() =>
                                      void requestRefreshLink(sub.id)
                                    }
                                  >
                                    <span className="flex items-center gap-2">
                                      <RefreshCwIcon className="size-4" />
                                      {m.admin_users_subs_action_refresh_link()}
                                    </span>
                                  </MenuItem>
                                  <MenuItem
                                    onClick={() => void viewAccessLogs(sub.id)}
                                  >
                                    <span className="flex items-center gap-2">
                                      <ScrollTextIcon className="size-4" />
                                      {m.admin_users_subs_action_access_logs()}
                                    </span>
                                  </MenuItem>
                                  <MenuSeparator />
                                  <MenuItem
                                    onClick={() => void requestEdit(sub)}
                                  >
                                    {m.admin_users_subs_action_edit()}
                                  </MenuItem>
                                  <MenuSeparator />
                                  <MenuItem
                                    variant="destructive"
                                    onClick={() => void requestDelete(sub.id)}
                                  >
                                    {m.admin_users_subs_action_delete()}
                                  </MenuItem>
                                </MenuPopup>
                              </Menu>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardPanel>
              ) : (
                <CardPanel className="py-8 text-center text-sm text-muted-foreground">
                  {m.admin_users_subs_empty()}
                </CardPanel>
              )}
            </Card>

            <TrafficTrend userId={userId} />

            {/* Recent traffic */}
            <Card className="min-w-0 overflow-hidden" render={<section />}>
              <CardHeader className="border-b py-4">
                <CardTitle className="text-sm font-semibold">
                  {m.admin_users_traffic_title()}
                </CardTitle>
              </CardHeader>
              {traffic.length > 0 ? (
                <CardPanel className="p-0 [&_td:first-child]:ps-6 [&_td:last-child]:pe-6 [&_th:first-child]:ps-6 [&_th:last-child]:pe-6">
                  <SubscriptionTrafficTable
                    records={traffic.map(
                      ({ record, nodeName, serverName }) => ({
                        id: record.id,
                        createdAt: record.createdAt,
                        sourceName: nodeName ?? serverName,
                        isServer: nodeName === null && serverName !== null,
                        uplinkBytes: record.uplinkBytes,
                        downlinkBytes: record.downlinkBytes,
                      }),
                    )}
                  />
                </CardPanel>
              ) : (
                <CardPanel className="py-8 text-center text-sm text-muted-foreground">
                  {m.component_subscription_traffic_empty()}
                </CardPanel>
              )}
            </Card>
          </div>

          <aside className="flex min-w-0 flex-col gap-6">
            <Card render={<section />}>
              <CardHeader className="border-b py-4">
                <CardTitle className="text-sm font-semibold">
                  {m.admin_page_users_profile_title()}
                </CardTitle>
              </CardHeader>
              <CardPanel>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                  <dt className="text-xs text-muted-foreground">
                    {m.admin_page_users_field_email()}
                  </dt>
                  <dd className="truncate">{user.email}</dd>
                  <dt className="text-xs text-muted-foreground">
                    {m.admin_page_users_field_verified()}
                  </dt>
                  <dd>
                    {user.emailVerified
                      ? m.admin_users_detail_email_verified()
                      : m.admin_users_detail_email_unverified()}
                  </dd>
                  <dt className="text-xs text-muted-foreground">
                    {m.admin_page_users_field_created()}
                  </dt>
                  <dd className="tabular-nums">
                    {new Date(user.createdAt).toLocaleDateString()}
                  </dd>
                </dl>
                {user.banned ? (
                  <div className="mt-3 flex flex-col gap-0.5 text-xs text-destructive">
                    {user.banReason ? (
                      <span>
                        {m.admin_users_detail_ban_reason({
                          reason: user.banReason,
                        })}
                      </span>
                    ) : null}
                    {user.banExpires ? (
                      <span>
                        {m.admin_users_detail_ban_expires({
                          date: new Date(user.banExpires).toLocaleString(),
                        })}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </CardPanel>
            </Card>

            <UserAccounts accounts={accounts} />

            <UserSessions userId={userId} />

            <UserNotes userId={userId} />

            <UserActivity userId={userId} />
          </aside>
        </div>
      </PageContent>
    </div>
  );
}
