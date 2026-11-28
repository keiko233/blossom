import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { DownloadIcon } from "lucide-react";
import type React from "react";
import { useState } from "react";

import { TableSkeleton } from "@/components/app-shell/skeletons";
import { ListPagination } from "@/components/list-pagination";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { downloadCsv } from "@/lib/download-csv";
import { formatDateTime } from "@/lib/format";
import { getPageCount } from "@/lib/pagination";
import type { RedeemDetailSearch } from "@/lib/redeem-search";
import { DEFAULT_PAGE_SIZE } from "@/lib/subscription-search";
import { REDEEM_PAGE_SIZES } from "@/orpc/redeem/schema";
import { m } from "@/paraglide/messages";
import {
  exportRedemptionsCsv,
  listRedeemRedemptions,
  REDEEM_QUERY_KEY,
} from "@/query/redeem";

export interface BatchRedemptionsTableProps {
  batchId: string;
  search: RedeemDetailSearch;
}

/** Who redeemed what in one batch, with a CSV export of all of it. */
export function BatchRedemptionsTable({
  batchId,
  search,
}: BatchRedemptionsTableProps): React.ReactElement {
  const navigate = useNavigate({ from: "/admin/access/redeem/$batchId" });
  const [isExporting, setIsExporting] = useState(false);

  const page = search.redemptionsPage ?? 1;
  const pageSize = search.pageSize ?? DEFAULT_PAGE_SIZE;
  const input = { batchId, page, pageSize };

  const { data, isPending, isPlaceholderData } = useQuery({
    queryKey: [...REDEEM_QUERY_KEY, "redemptions", input],
    queryFn: () => listRedeemRedemptions({ data: input }),
    placeholderData: keepPreviousData,
  });
  const rows = data?.rows ?? [];
  const total = data?.total ?? 0;
  const pageCount = getPageCount(total, pageSize);

  const exportCsv = async () => {
    setIsExporting(true);
    try {
      const result = await exportRedemptionsCsv({ data: { batchId } });
      downloadCsv(
        `redemptions-${new Date().toISOString().slice(0, 10)}.csv`,
        result.csv,
      );
      toastManager.add({
        type: result.truncated ? "warning" : "success",
        title: result.truncated
          ? m.admin_redeem_export_truncated({ count: result.count })
          : m.admin_redeem_export_done({ count: result.count }),
      });
    } catch {
      toastManager.add({
        type: "error",
        title: m.admin_redeem_export_error(),
      });
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <Card className="min-w-0 overflow-hidden" render={<section />}>
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm font-semibold">
          {m.admin_redeem_redemptions_title()}
        </CardTitle>
        <CardDescription>
          {m.admin_redeem_redemptions_description()}
        </CardDescription>
        <CardAction className="self-center">
          <Button
            disabled={total === 0}
            loading={isExporting}
            size="sm"
            variant="outline"
            onClick={() => void exportCsv()}
          >
            <DownloadIcon />
            {m.admin_redeem_export()}
          </Button>
        </CardAction>
      </CardHeader>
      <CardPanel className="p-0">
        {isPending ? (
          <TableSkeleton columns={4} rows={8} />
        ) : rows.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {m.admin_redeem_redemptions_empty()}
          </p>
        ) : (
          <div
            className={isPlaceholderData ? "opacity-60 transition-opacity" : ""}
          >
            <Table className="[&_td:first-child]:ps-6 [&_td:last-child]:pe-6 [&_th:first-child]:ps-6 [&_th:last-child]:pe-6">
              <TableHeader>
                <TableRow>
                  <TableHead>{m.admin_redeem_redemptions_col_user()}</TableHead>
                  <TableHead>{m.admin_redeem_redemptions_col_code()}</TableHead>
                  <TableHead className="hidden md:table-cell">
                    {m.admin_redeem_redemptions_col_subscription()}
                  </TableHead>
                  <TableHead>{m.admin_redeem_redemptions_col_time()}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>
                      <Link
                        className="flex flex-col"
                        params={{ userId: row.userId }}
                        to="/admin/access/users/$userId"
                      >
                        <span className="font-medium hover:underline">
                          {row.userName}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {row.userEmail}
                        </span>
                      </Link>
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {row.codePrefix}-…
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      {row.subscriptionId ? (
                        <Link
                          className="text-xs hover:underline"
                          search={{ q: row.subscriptionId }}
                          to="/admin/access/subscriptions"
                        >
                          {m.admin_redeem_redemptions_view_subscription()}
                        </Link>
                      ) : (
                        <Link
                          className="text-xs text-muted-foreground hover:underline"
                          params={{ userId: row.userId }}
                          to="/admin/access/users/$userId"
                        >
                          {m.admin_redeem_redemptions_no_subscription()}
                        </Link>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatDateTime(row.createdAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardPanel>
      {!isPending && rows.length > 0 ? (
        <CardFooter className="border-t py-3">
          <ListPagination
            link={(target) => (
              <Link
                from="/admin/access/redeem/$batchId"
                to="/admin/access/redeem/$batchId"
                search={(prev) => ({
                  ...prev,
                  redemptionsPage: target === 1 ? undefined : target,
                })}
              />
            )}
            page={page}
            pageCount={pageCount}
            pageSize={pageSize}
            pageSizes={REDEEM_PAGE_SIZES}
            total={total}
            onPageSizeChange={(size) =>
              void navigate({
                search: (prev) => ({
                  ...prev,
                  codesPage: undefined,
                  redemptionsPage: undefined,
                  pageSize: size === DEFAULT_PAGE_SIZE ? undefined : size,
                }),
                replace: true,
              })
            }
          />
        </CardFooter>
      ) : null}
    </Card>
  );
}
