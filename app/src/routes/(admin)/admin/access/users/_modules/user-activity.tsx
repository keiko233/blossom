import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type React from "react";

import { TableSkeleton } from "@/components/app-shell/skeletons";
import { AuditActivityList } from "@/components/audit-activity-list";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { m } from "@/paraglide/messages";
import { ADMIN_AUDIT_QUERY_KEY, listAdminAudit } from "@/query/admin-audit";

export interface UserActivityProps {
  userId: string;
}

const ACTIVITY_LIMIT = 5;

/** The latest admin actions taken on one user, with a link to the full trail. */
export function UserActivity({
  userId,
}: UserActivityProps): React.ReactElement {
  const { data, isPending } = useQuery({
    queryKey: [...ADMIN_AUDIT_QUERY_KEY, "user", userId],
    queryFn: () =>
      listAdminAudit({
        data: {
          targetType: "user",
          targetId: userId,
          page: 1,
          pageSize: ACTIVITY_LIMIT,
        },
      }),
  });

  return (
    <Card className="min-w-0 overflow-hidden" render={<section />}>
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm font-semibold">
          {m.admin_audit_user_activity_title()}
        </CardTitle>
        <CardAction className="self-center">
          <Button
            size="sm"
            variant="outline"
            render={
              <Link
                search={{ targetType: "user", targetId: userId }}
                to="/admin/operations/audit"
              />
            }
          >
            {m.admin_audit_user_activity_view_all()}
          </Button>
        </CardAction>
      </CardHeader>
      {isPending ? (
        <CardPanel className="p-0">
          <TableSkeleton columns={3} rows={5} />
        </CardPanel>
      ) : data && data.rows.length > 0 ? (
        <CardPanel className="py-2">
          <AuditActivityList entries={data.rows} />
        </CardPanel>
      ) : (
        <CardPanel>
          <p className="py-4 text-center text-sm text-muted-foreground">
            {m.admin_audit_user_activity_empty()}
          </p>
        </CardPanel>
      )}
    </Card>
  );
}
