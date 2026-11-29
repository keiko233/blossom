import { describe, expect, it, vi } from "vitest";

import type { ServerSshTarget } from "./ssh-server-session";
import {
  isSensitiveSftpPath,
  normalizeSftpPath,
  SftpClient,
  SftpError,
  validateAuthorizedKeys,
} from "./ssh-sftp";
import { createFakeSftpServer } from "./ssh-sftp-fake-server";
import {
  contentDisposition,
  handleSshSftpRequest,
  isSameOriginRequest,
  type SshSftpRouteDependencies,
} from "./ssh-sftp-route";

const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOc2/k3Zcoe35yAuzWq5Tn151YAQABrtVXrA5EXlKBfn ops@host";

describe("paths", () => {
  it("normalizes ~, relative and dot segments", () => {
    expect(normalizeSftpPath("~", "/home/u")).toBe("/home/u");
    expect(normalizeSftpPath("~/.ssh/../a", "/home/u")).toBe("/home/u/a");
    expect(normalizeSftpPath("docs", "/home/u")).toBe("/home/u/docs");
    expect(normalizeSftpPath("/../../etc", "/home/u")).toBe("/etc");
    expect(() => normalizeSftpPath("a\0b", "/home/u")).toThrow(SftpError);
  });

  it("flags lockout-sensitive paths", () => {
    expect(isSensitiveSftpPath("/home/u/.ssh/authorized_keys")).toBe(true);
    expect(isSensitiveSftpPath("/home/u/.ssh")).toBe(true);
    expect(isSensitiveSftpPath("/etc/ssh/sshd_config")).toBe(true);
    expect(isSensitiveSftpPath("/etc/sudoers.d/blossom")).toBe(true);
    expect(isSensitiveSftpPath("/home/u/notes.txt")).toBe(false);
  });

  it("validates authorized_keys bodies", () => {
    expect(validateAuthorizedKeys(`# keys\n${KEY}\n`)).toEqual({ ok: true });
    expect(validateAuthorizedKeys(`no-pty,from="10.0.0.1" ${KEY}`)).toEqual({
      ok: true,
    });
    expect(validateAuthorizedKeys(`${KEY}\nnot a key`)).toEqual({
      ok: false,
      line: 2,
    });
    expect(validateAuthorizedKeys("# only comments\n")).toEqual({
      ok: false,
      line: null,
    });
  });
});

describe("SftpClient", () => {
  it("lists, stats, reads and writes as the login user", async () => {
    const server = createFakeSftpServer({
      files: { "/home/blossom-ops/a.txt": "hello" },
    });
    const client = await SftpClient.open(server.channel);
    expect(client.homeDirectory).toBe("/home/blossom-ops");
    const entries = await client.list("/home/blossom-ops");
    expect(entries).toEqual([
      expect.objectContaining({
        name: "a.txt",
        type: "file",
        size: 5,
        mode: 0o644,
        sensitive: false,
      }),
    ]);
    expect(
      new TextDecoder().decode(
        await client.readFile("/home/blossom-ops/a.txt"),
      ),
    ).toBe("hello");
    const big = new Uint8Array(100_000).fill(65);
    expect(await client.writeFile("/home/blossom-ops/big.bin", big)).toBe(
      100_000,
    );
    expect(server.text("/home/blossom-ops/big.bin")).toHaveLength(100_000);
    await client.mkdir("/home/blossom-ops/dir");
    await client.rename(
      "/home/blossom-ops/a.txt",
      "/home/blossom-ops/dir/b.txt",
    );
    expect(server.text("/home/blossom-ops/dir/b.txt")).toBe("hello");
    await client.remove("/home/blossom-ops/dir/b.txt");
    await client.rmdir("/home/blossom-ops/dir");
    await client.close();
  });

  it("maps statuses and bounds reads", async () => {
    const server = createFakeSftpServer({
      files: { "/home/blossom-ops/big.txt": "x".repeat(2000) },
      denyWrite: (path) => path.startsWith("/etc"),
    });
    const client = await SftpClient.open(server.channel);
    await expect(client.stat("/missing")).rejects.toMatchObject({
      code: "no_such_file",
    });
    await expect(
      client.writeFile("/etc/passwd", new Uint8Array(1)),
    ).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(
      client.readFile("/home/blossom-ops/big.txt", 1000),
    ).rejects.toMatchObject({
      code: "too_large",
    });
    await client.close();
  });
});

describe("SFTP route", () => {
  const target: ServerSshTarget = {
    serverId: "srv-1",
    serverEnabled: true,
    sshEnabled: true,
    host: "203.0.113.7",
    port: 22,
    username: "blossom-ops",
    authStrategy: "ca",
    sshKeyId: null,
    privilegeProfile: "read_only",
    connectionMode: "direct",
    pinnedHostKeys: [],
  };

  function auth(
    overrides: { impersonatedBy?: string | null; fresh?: boolean } = {},
  ) {
    const now = new Date();
    const at =
      overrides.fresh === false ? new Date(now.getTime() - 3_600_000) : now;
    return {
      user: {
        id: "usr-1",
        email: "admin@example.com",
        role: "admin",
        banned: false,
      },
      session: {
        id: "ses-1",
        createdAt: at,
        updatedAt: at,
        expiresAt: new Date(now.getTime() + 3_600_000),
        impersonatedBy: overrides.impersonatedBy ?? null,
      },
    };
  }

  function deps(files: Record<string, string> = {}, authOverrides = {}) {
    const server = createFakeSftpServer({ files });
    const audit = vi.fn(async () => undefined);
    const dependencies: SshSftpRouteDependencies = {
      authenticate: async () => auth(authOverrides) as never,
      loadTarget: async () => target,
      openClient: () => SftpClient.open(server.connect()),
      audit,
    };
    return { server, audit, dependencies };
  }

  function request(op: string, init: RequestInit & { query?: string } = {}) {
    return new Request(
      `https://blossom.example.com/api/admin/servers/srv-1/ssh/sftp/${op}${init.query ?? ""}`,
      {
        ...init,
        headers: {
          origin: "https://blossom.example.com",
          "sec-fetch-site": "same-origin",
          ...init.headers,
        },
      },
    );
  }

  it("downloads with untrusted-output headers and an RFC 5987 filename", async () => {
    const { dependencies, audit } = deps({
      '/home/blossom-ops/résumé "x".html': "<script>1</script>",
    });
    const response = await handleSshSftpRequest(
      request("download", {
        query: `?path=${encodeURIComponent('~/résumé "x".html')}`,
      }),
      { serverId: "srv-1", op: "download" },
      dependencies,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=\"r_sum_ _x_.html\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22x%22.html",
    );
    expect(await response.text()).toBe("<script>1</script>");
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ op: "download", bytes: 18, failed: false }),
    );
    expect(JSON.stringify(audit.mock.calls)).not.toContain("<script>");
  });

  it("serves the bounded editor as text/plain and flags sensitive files", async () => {
    const { dependencies } = deps({
      "/home/blossom-ops/.ssh/authorized_keys": KEY,
    });
    const response = await handleSshSftpRequest(
      request("read", { query: "?path=~/.ssh/authorized_keys" }),
      { serverId: "srv-1", op: "read" },
      dependencies,
    );
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("x-blossom-sensitive")).toBe("1");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("requires confirmation and valid content for authorized_keys writes", async () => {
    const { dependencies, server, audit } = deps({
      "/home/blossom-ops/.ssh/authorized_keys": KEY,
    });
    const write = (body: string, confirm: boolean) =>
      handleSshSftpRequest(
        request("write", {
          method: "POST",
          query: `?path=~/.ssh/authorized_keys${confirm ? "&confirmSensitive=1" : ""}`,
          body,
          headers: { "content-type": "text/plain" },
        }),
        { serverId: "srv-1", op: "write" },
        dependencies,
      );
    expect((await write(`${KEY}\n`, false)).status).toBe(428);
    const invalid = await write("# nothing\n", true);
    expect(invalid.status).toBe(422);
    expect(server.text("/home/blossom-ops/.ssh/authorized_keys")).toBe(KEY);
    const ok = await write(
      `${KEY}\n${KEY.replace("ops@host", "second")}\n`,
      true,
    );
    expect(ok.status).toBe(200);
    expect(server.text("/home/blossom-ops/.ssh/authorized_keys")).toContain(
      "second",
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        op: "write",
        sensitive: true,
        failed: true,
        errorCode: "sensitive_confirmation_required",
      }),
    );
    expect(JSON.stringify(audit.mock.calls)).not.toContain("AAAAC3");
  });

  it("rejects uploads to authorized_keys and oversize text writes", async () => {
    const { dependencies } = deps();
    const upload = await handleSshSftpRequest(
      request("upload", {
        method: "POST",
        query: "?path=~/.ssh/authorized_keys&confirmSensitive=1",
        body: KEY,
      }),
      { serverId: "srv-1", op: "upload" },
      dependencies,
    );
    expect(upload.status).toBe(409);
    const big = await handleSshSftpRequest(
      request("write", {
        method: "POST",
        query: "?path=~/big.txt",
        body: "x".repeat(1024 * 1024 + 1),
        headers: { "content-type": "text/plain" },
      }),
      { serverId: "srv-1", op: "write" },
      deps().dependencies,
    );
    expect(big.status).toBe(413);
  });

  it("requires step-up for mutations, refuses impersonation and cross-origin requests", async () => {
    const stale = await handleSshSftpRequest(
      request("mkdir", {
        method: "POST",
        body: JSON.stringify({ path: "~/d" }),
      }),
      { serverId: "srv-1", op: "mkdir" },
      deps({}, { fresh: false }).dependencies,
    );
    expect(stale.status).toBe(403);
    expect(await stale.json()).toEqual({ error: "step_up_required" });
    const impersonated = await handleSshSftpRequest(
      request("list"),
      { serverId: "srv-1", op: "list" },
      deps({}, { impersonatedBy: "other-admin" }).dependencies,
    );
    expect(impersonated.status).toBe(403);
    const crossOrigin = await handleSshSftpRequest(
      new Request(
        "https://blossom.example.com/api/admin/servers/srv-1/ssh/sftp/delete",
        {
          method: "POST",
          headers: {
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
          },
          body: "{}",
        },
      ),
      { serverId: "srv-1", op: "delete" },
      deps().dependencies,
    );
    expect(crossOrigin.status).toBe(403);
  });

  it("lists directories without auditing reads of metadata", async () => {
    const { dependencies, audit } = deps({ "/home/blossom-ops/a.txt": "x" });
    const response = await handleSshSftpRequest(
      request("list"),
      { serverId: "srv-1", op: "list" },
      dependencies,
    );
    expect(await response.json()).toMatchObject({
      path: "/home/blossom-ops",
      entries: [{ name: "a.txt" }],
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it("knows which requests are same-origin", () => {
    expect(isSameOriginRequest(new Request("https://a.example/x"))).toBe(true);
    expect(
      isSameOriginRequest(
        new Request("https://a.example/x", { method: "POST" }),
      ),
    ).toBe(false);
    expect(contentDisposition("")).toBe(
      "attachment; filename=\"download\"; filename*=UTF-8''download",
    );
  });
});
