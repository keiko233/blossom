import { Link } from "@tanstack/react-router";
import { AlertTriangleIcon } from "lucide-react";
import type React from "react";

import { KeyValueGridSkeleton } from "@/components/app-shell/skeletons";
import { NodeHealthBadge } from "@/components/node-health-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardAction,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import type { EffectiveNodePreview } from "@/lib/access-impact";
import { m } from "@/paraglide/messages";

export interface EffectiveNodePreviewPanelProps {
  /** Undefined while the node (and group) lists are loading. */
  preview: EffectiveNodePreview | undefined;
  isError?: boolean;
  /** Group names by id, to say which group reaches a node. */
  groupNames?: ReadonlyMap<string, string>;
  /** Shown when nothing is selected yet. */
  emptyMessage: string;
  /** Shown when a selection resolves to no nodes at all. */
  noNodesMessage?: string;
  hasSelection: boolean;
}

/**
 * The unique nodes a selection resolves to, with the server, protocol and the
 * agent-reported state of each. It deliberately avoids "usable" wording: the
 * state is the agent's last report, and a node that was just added to a group
 * is withheld from existing subscriptions until the agent applies it.
 */
export function EffectiveNodePreviewPanel({
  preview,
  isError,
  groupNames,
  emptyMessage,
  noNodesMessage,
  hasSelection,
}: EffectiveNodePreviewPanelProps): React.ReactElement {
  return (
    <Card
      className="min-w-0"
      render={<section aria-label={m.admin_access_preview_title()} />}
    >
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm font-semibold">
          {m.admin_access_preview_title()}
        </CardTitle>
        {preview ? (
          <CardAction className="self-center">
            <span className="text-xs text-muted-foreground">
              {m.admin_access_preview_count({ count: preview.nodes.length })}
            </span>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardPanel className="flex flex-col gap-3">
        {isError ? (
          <p className="text-sm text-destructive">
            {m.admin_access_preview_error()}
          </p>
        ) : !preview ? (
          <KeyValueGridSkeleton items={4} />
        ) : (
          <>
            {preview.nodes.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {hasSelection ? (noNodesMessage ?? emptyMessage) : emptyMessage}
              </p>
            ) : (
              <ul className="flex flex-col divide-y">
                {preview.nodes.map(({ node, health, filtered, groupIds }) => (
                  <li
                    key={node.id}
                    className="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        className="min-w-0 truncate text-sm font-medium underline-offset-4 hover:underline"
                        params={{
                          serverId: node.serverSummary.id,
                          nodeId: node.id,
                        }}
                        to="/admin/servers/$serverId/inbounds/$nodeId"
                      >
                        {node.name}
                      </Link>
                      <Badge variant="outline">{node.protocol}</Badge>
                      <NodeHealthBadge health={health} />
                      {filtered ? (
                        <span className="text-xs text-muted-foreground">
                          {node.serverSummary.trafficSuspended
                            ? m.admin_access_preview_traffic_suspended()
                            : m.admin_access_preview_withheld()}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                      <Link
                        className="underline-offset-4 hover:underline"
                        params={{ serverId: node.serverSummary.id }}
                        to="/admin/servers/$serverId/overview"
                      >
                        {node.serverSummary.name}
                      </Link>
                      <span className="font-mono">
                        {node.resolvedAddress}:{node.listenPort}
                      </span>
                      {groupNames && groupIds.length > 0 ? (
                        <span>
                          {m.admin_access_preview_via({
                            groups: groupIds
                              .map((id) => groupNames.get(id) ?? id)
                              .join(", "),
                          })}
                        </span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <PreviewWarnings groupNames={groupNames} preview={preview} />
            <p className="text-xs text-muted-foreground">
              {m.admin_access_preview_note()}
            </p>
          </>
        )}
      </CardPanel>
    </Card>
  );
}

function PreviewWarnings({
  preview,
  groupNames,
}: {
  preview: EffectiveNodePreview;
  groupNames?: ReadonlyMap<string, string>;
}): React.ReactElement | null {
  const warnings: string[] = [];
  if (preview.filteredCount > 0) {
    warnings.push(
      m.admin_access_preview_filtered({ count: preview.filteredCount }),
    );
  }
  if (preview.needsAttentionCount > 0) {
    warnings.push(
      m.admin_access_preview_attention({ count: preview.needsAttentionCount }),
    );
  }
  if (preview.emptyGroupIds.length > 0) {
    warnings.push(
      m.admin_access_preview_empty_groups({
        names: preview.emptyGroupIds
          .map((id) => groupNames?.get(id) ?? id)
          .join(", "),
      }),
    );
  }
  if (preview.missingNodeIds.length > 0) {
    warnings.push(
      m.admin_access_preview_missing({ count: preview.missingNodeIds.length }),
    );
  }
  if (preview.unknownGroupIds.length > 0) {
    warnings.push(
      m.admin_access_preview_unknown_groups({
        count: preview.unknownGroupIds.length,
      }),
    );
  }
  if (warnings.length === 0) return null;

  return (
    <Alert role="status" variant="warning">
      <AlertTriangleIcon />
      <AlertDescription>
        <ul className="flex flex-col gap-1">
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
