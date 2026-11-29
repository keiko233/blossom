import type { AdminSshPtyAcceptContext } from "@/lib/admin-ssh-pty-route";

/**
 * Cloudflare Workers terminate the admin browser at the stateless Worker, but
 * Phase 1a browsers connect directly to the registered gateway with a
 * single-use ticket. This route therefore refuses to relay over the Worker;
 * the panel uses the gateway URL returned by the session-ticket function.
 */
export async function acceptAdminSshPty(
  _request: Request,
  _context: AdminSshPtyAcceptContext,
): Promise<Response> {
  return Response.json(
    {
      error: "gateway_direct_required",
      message: "Connect the SSH terminal directly to the registered gateway",
    },
    { status: 501, headers: { "cache-control": "no-store" } },
  );
}
