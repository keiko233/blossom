import { CopyIcon } from "lucide-react";
import { useState } from "react";
import { createCallable } from "react-call";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toastManager } from "@/components/ui/toast";
import { m } from "@/paraglide/messages";

/** Matches the dialog popup's exit animation before react-call unmounts it. */
const EXIT_MS = 200;

export interface TokenRevealProps {
  /** The one-time plaintext agent token. */
  token: string;
}

/**
 * Imperative one-time agent-token reveal: `await TokenRevealDialog.call({ token })`.
 *
 * The plaintext is never stored, so this is the only chance to copy it —
 * surfaced after server creation and token reset. Render `<TokenRevealDialog />`
 * once high in the tree; `call.ended` drives the controlled `open` so the exit
 * animation plays. The token is the server-level credential the agent presents
 * to pull the (multi-inbound) config and post heartbeats.
 */
export const TokenRevealDialog = createCallable<TokenRevealProps, void>(
  ({ call, token }) => {
    const [copying, setCopying] = useState<"token" | "command" | null>(null);
    // Callable components only mount on client-side .call(), so window is safe.
    const dockerCommand = [
      "docker run -d --name blossom-agent",
      "--restart unless-stopped",
      "--network host",
      "--cap-add NET_ADMIN",
      "--device /dev/net/tun",
      `-e AGENT_URL=${window.location.origin}/api`,
      `-e AGENT_TOKEN=${token}`,
      "-v blossom-agent-data:/data",
      "ghcr.io/keiko233/blossom/server-agent:latest",
    ].join(" ");

    const copy = async (
      target: "token" | "command",
      text: string,
      title: string,
    ) => {
      setCopying(target);
      try {
        await navigator.clipboard.writeText(text);
        toastManager.add({ type: "success", title });
      } finally {
        setCopying(null);
      }
    };

    return (
      <Dialog
        open={!call.ended}
        onOpenChange={(open) => {
          if (!open && !call.ended) {
            call.end();
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{m.admin_proxies_servers_token_title()}</DialogTitle>
            <DialogDescription>
              {m.admin_proxies_servers_token_description()}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 px-6">
            <div className="flex items-center gap-2 rounded-lg border bg-muted/32 p-3">
              <code className="min-w-0 flex-1 truncate font-mono text-xs">
                {token}
              </code>
              <Button
                type="button"
                variant="secondary"
                size="icon"
                aria-label={m.common_action_copy()}
                disabled={copying !== null}
                loading={copying === "token"}
                onClick={() =>
                  void copy(
                    "token",
                    token,
                    m.admin_proxies_servers_toast_token_copied(),
                  )
                }
              >
                <CopyIcon />
              </Button>
            </div>
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">
                {m.admin_proxies_servers_token_docker_label()}
              </p>
              <div className="flex items-start gap-2 rounded-lg border bg-muted/32 p-3">
                <code className="min-w-0 flex-1 font-mono text-xs break-all">
                  {dockerCommand}
                </code>
                <Button
                  type="button"
                  variant="secondary"
                  size="icon"
                  aria-label={m.common_action_copy()}
                  disabled={copying !== null}
                  loading={copying === "command"}
                  onClick={() =>
                    void copy(
                      "command",
                      dockerCommand,
                      m.admin_proxies_servers_toast_command_copied(),
                    )
                  }
                >
                  <CopyIcon />
                </Button>
              </div>
            </div>
          </div>
          <DialogFooter>
            <DialogClose render={<Button />}>
              {m.admin_proxies_servers_token_done()}
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  },
  EXIT_MS,
);
