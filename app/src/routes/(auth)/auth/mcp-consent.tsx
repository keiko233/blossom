import { createFileRoute, redirect } from "@tanstack/react-router";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { getSession } from "@/lib/auth";
import { isLoopbackUrl } from "@/lib/oauth-callback";
import { m } from "@/paraglide/messages";

export const Route = createFileRoute("/(auth)/auth/mcp-consent")({
  beforeLoad: async () => {
    const session = await getSession();

    if (!session) {
      throw redirect({ to: "/auth/login" });
    }

    if (session.user.role !== "admin" || session.user.banned) {
      throw redirect({ to: "/dashboard" });
    }

    return { session };
  },
  component: RouteComponent,
});

function RouteComponent() {
  const [pendingDecision, setPendingDecision] = useState<boolean | null>(null);
  const [callbackUrl, setCallbackUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [isCopying, setIsCopying] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const oauthQuery =
    typeof window !== "undefined" ? window.location.search.slice(1) : "";

  const handleDecision = async (accept: boolean) => {
    setPendingDecision(accept);
    setErrorMessage(null);
    try {
      const response = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accept,
          oauth_query: oauthQuery,
        }),
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message ?? m.mcp_consent_error_failed());
      }

      const data: unknown = await response.json();
      const redirectUri = getRedirectUri(data);
      if (!redirectUri) {
        throw new Error(m.mcp_consent_error_missing_callback());
      }

      if (accept && isLoopbackUrl(redirectUri)) {
        setCallbackUrl(redirectUri);
        setPendingDecision(null);
        return;
      }
      window.location.href = redirectUri;
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : m.mcp_consent_error_auth_failed(),
      );
      setPendingDecision(null);
    }
  };

  const copyCallbackUrl = async () => {
    if (!callbackUrl) return;
    setIsCopying(true);
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopied(true);
    } catch {
      setErrorMessage(m.mcp_consent_error_copy_failed());
    } finally {
      setIsCopying(false);
    }
  };

  if (callbackUrl) {
    return (
      <Card className="w-full max-w-lg">
        <CardHeader>
          <CardTitle>{m.mcp_consent_approved_title()}</CardTitle>
          <CardDescription>
            {m.mcp_consent_approved_description()}
          </CardDescription>
        </CardHeader>

        <CardPanel className="flex flex-col gap-4">
          <code className="max-h-40 overflow-auto rounded-lg bg-muted p-3 text-xs break-all">
            {callbackUrl}
          </code>

          {errorMessage ? (
            <p className="text-sm text-destructive-foreground">
              {errorMessage}
            </p>
          ) : null}

          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              className="flex-1"
              loading={isCopying}
              onClick={() => void copyCallbackUrl()}
            >
              {copied ? <CheckIcon /> : <CopyIcon />}
              {copied ? m.mcp_consent_copied_url() : m.mcp_consent_copy_url()}
            </Button>
            <Button
              className="flex-1"
              onClick={() => {
                window.location.href = callbackUrl;
              }}
              variant="secondary"
            >
              <ExternalLinkIcon />
              {m.mcp_consent_open_url()}
            </Button>
          </div>

          <p className="text-xs text-muted-foreground">
            {m.mcp_consent_callback_warning()}
          </p>
        </CardPanel>
      </Card>
    );
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <CardTitle>{m.mcp_consent_title()}</CardTitle>
        <CardDescription>{m.mcp_consent_description()}</CardDescription>
      </CardHeader>

      <CardPanel className="flex flex-col gap-4">
        <div className="space-y-2 text-sm">
          <p>
            <strong>{m.mcp_consent_scopes_heading()}</strong>
          </p>
          <ul className="ml-4 list-disc space-y-1">
            <li>
              <code>blossom:mcp:read</code> {m.mcp_consent_scope_read()}
            </li>
            <li>
              <code>blossom:mcp:write</code> {m.mcp_consent_scope_write()}
            </li>
            <li>
              <code>offline_access</code> {m.mcp_consent_scope_offline()}
            </li>
          </ul>
        </div>

        <p className="rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
          {m.mcp_consent_remote_note()}
        </p>

        {errorMessage ? (
          <p className="text-sm text-destructive-foreground">{errorMessage}</p>
        ) : null}

        <div className="flex gap-2">
          <Button
            className="flex-1"
            onClick={() => handleDecision(true)}
            disabled={pendingDecision !== null}
            loading={pendingDecision === true}
          >
            {m.mcp_consent_approve()}
          </Button>
          <Button
            className="flex-1"
            variant="secondary"
            onClick={() => handleDecision(false)}
            disabled={pendingDecision !== null}
            loading={pendingDecision === false}
          >
            {m.mcp_consent_deny()}
          </Button>
        </div>
      </CardPanel>
    </Card>
  );
}

function getRedirectUri(value: unknown): string | null {
  if (
    typeof value === "object" &&
    value !== null &&
    "redirect_uri" in value &&
    typeof value.redirect_uri === "string"
  ) {
    return value.redirect_uri;
  }

  return null;
}
