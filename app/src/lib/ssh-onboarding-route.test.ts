import { describe, expect, it } from "vitest";

import type { Database } from "@/db";
import { generateSshOnboardingToken } from "@/lib/ssh-onboarding-token";

import {
  handleSshOnboardingInstallScript,
  sshBootstrapInstallToken,
} from "./ssh-onboarding-route";

interface DraftRow {
  id: string;
  username: string;
  privilegeProfile: "read_only" | "full_sudo";
  tempKeyId: string | null;
  expiresAt: Date;
}

function fakeDb(row: DraftRow | null, staticPublicKey?: string): Database {
  return {
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            if ("publicKey" in fields) {
              return staticPublicKey ? [{ publicKey: staticPublicKey }] : [];
            }
            return row ? [row] : [];
          },
        }),
      }),
    }),
  } as unknown as Database;
}

function makeRequest(token: string, method = "GET"): Request {
  return new Request(
    `http://localhost:3000/api/ssh/onboarding/install/${token}`,
    { method },
  );
}

describe("sshBootstrapInstallToken", () => {
  it("strips only a trailing .sh", () => {
    expect(sshBootstrapInstallToken("onb_abc.sh")).toBe("onb_abc");
    expect(sshBootstrapInstallToken("onb_abc")).toBe("onb_abc");
    expect(sshBootstrapInstallToken("onb_abc.sh.sh")).toBe("onb_abc.sh");
  });
});

describe("handleSshOnboardingInstallScript", () => {
  const { token } = generateSshOnboardingToken();
  const row: DraftRow = {
    id: "draft-1",
    username: "blossom-ops",
    privilegeProfile: "read_only",
    tempKeyId: null,
    expiresAt: new Date(Date.now() + 60_000),
  };

  it("serves the POSIX sh bootstrap script for a valid, unexpired token", async () => {
    const response = await handleSshOnboardingInstallScript(
      makeRequest(`${token}.sh`),
      `${token}.sh`,
      {
        db: fakeDb(row),
        publicOrigin: "https://blossom.example.com",
        loadCaPublicKeys: async () => [
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey",
        ],
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/x-shellscript; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.text();
    expect(body).toContain(token);
    expect(body).toContain("TrustedUserCAKeys");
    expect(body).not.toContain("python");
  });

  it("returns 404 for malformed, unknown, or expired tokens", async () => {
    const malformed = await handleSshOnboardingInstallScript(
      makeRequest("onb_short.sh"),
      "onb_short.sh",
      {
        db: fakeDb(row),
        publicOrigin: "https://blossom.example.com",
        loadCaPublicKeys: async () => [],
      },
    );
    expect(malformed.status).toBe(404);

    const missing = await handleSshOnboardingInstallScript(
      makeRequest(`${token}.sh`),
      `${token}.sh`,
      {
        db: fakeDb(null),
        publicOrigin: "https://blossom.example.com",
        loadCaPublicKeys: async () => [],
      },
    );
    expect(missing.status).toBe(404);

    const expired = await handleSshOnboardingInstallScript(
      makeRequest(`${token}.sh`),
      `${token}.sh`,
      {
        db: fakeDb({ ...row, expiresAt: new Date(Date.now() - 60_000) }),
        publicOrigin: "https://blossom.example.com",
        now: () => new Date(Date.now() + 60_000),
        loadCaPublicKeys: async () => [],
      },
    );
    expect(expired.status).toBe(404);

    for (const response of [malformed, missing, expired]) {
      expect(await response.text()).not.toContain(token);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("returns 405 for non-GET/HEAD methods", async () => {
    const response = await handleSshOnboardingInstallScript(
      makeRequest(`${token}.sh`, "POST"),
      `${token}.sh`,
      {
        db: fakeDb(row),
        publicOrigin: "https://blossom.example.com",
        loadCaPublicKeys: async () => [],
      },
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });
});
