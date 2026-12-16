import handler from "@tanstack/react-start/server-entry";

import { ensureMaintenanceSchedulerStarted } from "@/lib/maintenance-scheduler";
import { paraglideMiddleware } from "@/paraglide/server";

function shouldBypassParaglide(request: Request): boolean {
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    return true;
  }
  return new URL(request.url).pathname === "/api/agent/ws";
}

// Start the PostgreSQL-backed maintenance scheduler once in self-hosted Node.
void ensureMaintenanceSchedulerStarted();

export default {
  fetch: (...args: Parameters<typeof handler.fetch>) => {
    void ensureMaintenanceSchedulerStarted();
    return shouldBypassParaglide(args[0])
      ? handler.fetch(...args)
      : paraglideMiddleware(args[0], () => handler.fetch(...args));
  },
};
