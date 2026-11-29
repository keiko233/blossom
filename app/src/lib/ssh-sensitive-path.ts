/**
 * Files whose edits can lock Blossom (or the operator) out of the host. This
 * module is browser-safe so the SFTP pane can warn before sending a request;
 * the server uses the same rule before it mutates anything.
 */
export function isSensitiveSftpPath(path: string): boolean {
  return (
    /\/\.ssh(\/(authorized_keys2?|config|rc|environment|id_[^/]+))?$/.test(
      path,
    ) ||
    /^\/etc\/ssh(\/|$)/.test(path) ||
    /^\/etc\/sudoers(\.d)?(\/|$)/.test(path)
  );
}
