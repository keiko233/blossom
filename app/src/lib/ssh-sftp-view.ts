import type { SshSftpEntry } from "@blossom/contracts/ssh-host-ops";

import { isSensitiveSftpPath } from "./ssh-sensitive-path";

export { isSensitiveSftpPath } from "./ssh-sensitive-path";

/**
 * Presentation helpers for the login-user SFTP pane. Paths are already
 * normalized by the SSH backend; these helpers only build breadcrumbs and
 * human-readable Unix metadata without touching remote state.
 */

export interface SftpBreadcrumb {
  label: string;
  path: string;
}

/** Renders the low nine permission bits as `rwxrwxrwx`. */
export function formatSftpMode(mode: number | null): string {
  if (mode === null) return "---------";
  const bits = mode & 0o777;
  let out = "";
  for (const shift of [6, 3, 0]) {
    const value = (bits >> shift) & 0o7;
    out += value & 0o4 ? "r" : "-";
    out += value & 0o2 ? "w" : "-";
    out += value & 0o1 ? "x" : "-";
  }
  return out;
}

/** Parent directory, or null at the filesystem root. */
export function sftpParentPath(path: string): string | null {
  if (path === "/") return null;
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}

/**
 * Home-relative breadcrumbs when the path is inside the login user's home,
 * otherwise an absolute trail from `/`.
 */
export function sftpBreadcrumbs(home: string, path: string): SftpBreadcrumb[] {
  const normalizedHome = home.replace(/\/+$/, "") || "/";
  const normalizedPath = path.replace(/\/+$/, "") || "/";
  if (
    normalizedPath === normalizedHome ||
    normalizedPath.startsWith(`${normalizedHome}/`)
  ) {
    const relative =
      normalizedPath === normalizedHome
        ? ""
        : normalizedPath.slice(normalizedHome.length + 1);
    const crumbs: SftpBreadcrumb[] = [{ label: "~", path: normalizedHome }];
    let current = normalizedHome;
    for (const segment of relative.split("/").filter(Boolean)) {
      current = current === "/" ? `/${segment}` : `${current}/${segment}`;
      crumbs.push({ label: segment, path: current });
    }
    return crumbs;
  }
  if (normalizedPath === "/") return [{ label: "/", path: "/" }];
  const crumbs: SftpBreadcrumb[] = [{ label: "/", path: "/" }];
  let current = "";
  for (const segment of normalizedPath.split("/").filter(Boolean)) {
    current += `/${segment}`;
    crumbs.push({ label: segment, path: current });
  }
  return crumbs;
}

export function joinSftpPath(directory: string, name: string): string {
  return directory === "/" ? `/${name}` : `${directory}/${name}`;
}

/** Upload target sensitivity, using the same rule as the server. */
export function isSensitiveSftpUploadPath(
  directory: string,
  name: string,
): boolean {
  return isSensitiveSftpPath(joinSftpPath(directory, name));
}

export function isEditableSftpFile(entry: SshSftpEntry): boolean {
  return (
    entry.type === "file" && (entry.size === null || entry.size <= 1024 * 1024)
  );
}

/** Extra lockout warning beyond the backend's generic sensitive-path flag. */
export function isAuthorizedKeysSftpPath(path: string): boolean {
  return /\/\.ssh\/authorized_keys2?$/.test(path);
}

/** A stable key for table rows and missing-port highlighting. */
export function sftpEntryKey(entry: SshSftpEntry): string {
  return `${entry.type}:${entry.path}`;
}
