/**
 * Pure jump-graph cycle check mirroring the recursive CTE in
 * `query/ssh-profiles.ts`. The SQL guard is authoritative (it runs in the same
 * statement as the update); this function keeps the rule testable and gives
 * callers a clear error before attempting the write.
 */

export interface SshJumpEdge {
  serverId: string;
  jumpServerId: string | null;
}

export function wouldCreateSshJumpCycle(
  edges: readonly SshJumpEdge[],
  serverId: string,
  jumpServerId: string | null,
): boolean {
  if (!jumpServerId) return false;
  const next = new Map(edges.map((edge) => [edge.serverId, edge.jumpServerId]));
  const visited = new Set<string>([serverId]);
  let current: string | null = jumpServerId;
  while (current) {
    if (visited.has(current)) return true;
    visited.add(current);
    current = next.get(current) ?? null;
  }
  return false;
}
