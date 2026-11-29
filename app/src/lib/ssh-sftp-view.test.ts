import { describe, expect, it } from "vitest";

import {
  formatSftpMode,
  isAuthorizedKeysSftpPath,
  isEditableSftpFile,
  isSensitiveSftpUploadPath,
  joinSftpPath,
  sftpBreadcrumbs,
  sftpParentPath,
} from "./ssh-sftp-view";

describe("SFTP view helpers", () => {
  it("formats permission bits", () => {
    expect(formatSftpMode(0o644)).toBe("rw-r--r--");
    expect(formatSftpMode(0o755)).toBe("rwxr-xr-x");
    expect(formatSftpMode(0o4755)).toBe("rwxr-xr-x");
    expect(formatSftpMode(null)).toBe("---------");
  });

  it("walks parents without escaping the root", () => {
    expect(sftpParentPath("/")).toBeNull();
    expect(sftpParentPath("/home")).toBe("/");
    expect(sftpParentPath("/home/blossom-ops/a")).toBe("/home/blossom-ops");
  });

  it("builds home-relative and absolute breadcrumbs", () => {
    expect(sftpBreadcrumbs("/home/u", "/home/u/project/src")).toEqual([
      { label: "~", path: "/home/u" },
      { label: "project", path: "/home/u/project" },
      { label: "src", path: "/home/u/project/src" },
    ]);
    expect(sftpBreadcrumbs("/home/u", "/var/log")).toEqual([
      { label: "/", path: "/" },
      { label: "var", path: "/var" },
      { label: "log", path: "/var/log" },
    ]);
    expect(sftpBreadcrumbs("/home/u", "/")).toEqual([
      { label: "/", path: "/" },
    ]);
  });

  it("joins paths and bounds editable files", () => {
    expect(joinSftpPath("/", "etc")).toBe("/etc");
    expect(joinSftpPath("/home/u", "a.txt")).toBe("/home/u/a.txt");
    expect(
      isEditableSftpFile({
        name: "a.txt",
        path: "/home/u/a.txt",
        type: "file",
        size: 1024 * 1024,
        mode: 0o644,
        modifiedAt: null,
        sensitive: false,
      }),
    ).toBe(true);
    expect(
      isEditableSftpFile({
        name: "big.bin",
        path: "/home/u/big.bin",
        type: "file",
        size: 1024 * 1024 + 1,
        mode: 0o644,
        modifiedAt: null,
        sensitive: false,
      }),
    ).toBe(false);
    expect(
      isEditableSftpFile({
        name: "dir",
        path: "/home/u/dir",
        type: "directory",
        size: null,
        mode: 0o755,
        modifiedAt: null,
        sensitive: false,
      }),
    ).toBe(false);
  });

  it("recognizes authorized_keys files", () => {
    expect(isAuthorizedKeysSftpPath("/home/u/.ssh/authorized_keys")).toBe(true);
    expect(isAuthorizedKeysSftpPath("/home/u/.ssh/authorized_keys2")).toBe(
      true,
    );
    expect(isAuthorizedKeysSftpPath("/home/u/.ssh/config")).toBe(false);
  });

  it("uses the server's sensitive-path rule for uploads", () => {
    expect(isSensitiveSftpUploadPath("/home/u/.ssh", "authorized_keys")).toBe(
      true,
    );
    expect(isSensitiveSftpUploadPath("/etc/ssh", "sshd_config")).toBe(true);
    expect(isSensitiveSftpUploadPath("/home/u", "notes.txt")).toBe(false);
  });
});
