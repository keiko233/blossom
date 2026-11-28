import type {
  SshExecOptions,
  SshExecResult,
  SshSession,
} from "@blossom/contracts/ssh";

/**
 * Small helpers shared by the SSH host-operation modules. Every remote
 * command is built from fixed text plus `shellQuote`d values; nothing the
 * operator types is ever interpolated unquoted. Secrets travel on `stdin`
 * only (never argv, environment or files), and remote output is decoded for
 * parsing but never copied into errors, audit rows or logs.
 */

/** The subset of an `SshSession` the host-operation modules need. */
export type SshExecutor = Pick<SshSession, "exec">;

export const DEFAULT_SSH_EXEC_TIMEOUT_MS = 30_000;

/** POSIX single-quote escaping for `sh`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const decoder = new TextDecoder("utf-8", { fatal: false });

export function decodeSshOutput(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export interface SshTextResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a command and decodes both streams as UTF-8. */
export async function execText(
  session: SshExecutor,
  command: string,
  options: SshExecOptions = {},
): Promise<SshTextResult> {
  const result: SshExecResult = await session.exec(command, {
    timeoutMs: DEFAULT_SSH_EXEC_TIMEOUT_MS,
    ...options,
  });
  return {
    exitCode: result.exitCode,
    stdout: decodeSshOutput(result.stdout),
    stderr: decodeSshOutput(result.stderr),
  };
}

/**
 * A remote command failed. `message` is fixed text chosen by the caller;
 * remote stderr is deliberately not included so it never reaches audit rows,
 * job records or the browser.
 */
export class SshRemoteCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "SshRemoteCommandError";
  }
}

/** Runs a command and returns stdout, throwing a normalized error on failure. */
export async function execChecked(
  session: SshExecutor,
  command: string,
  failure: { code: string; message: string },
  options: SshExecOptions = {},
): Promise<string> {
  const result = await execText(session, command, options);
  if (result.exitCode !== 0) {
    throw new SshRemoteCommandError(
      failure.code,
      failure.message,
      result.exitCode,
    );
  }
  return result.stdout;
}

/**
 * Splits the output of a probe script that prints `@@<section>` headers into
 * sections, so one exec round-trip can gather several facts.
 */
export function splitProbeSections(output: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current: string | null = null;
  let lines: string[] = [];
  for (const line of output.split("\n")) {
    const header = /^@@([a-z0-9_]+)$/.exec(line.trimEnd());
    if (header) {
      if (current !== null) sections.set(current, lines.join("\n").trim());
      current = header[1]!;
      lines = [];
      continue;
    }
    if (current !== null) lines.push(line);
  }
  if (current !== null) sections.set(current, lines.join("\n").trim());
  return sections;
}

/** `systemd-run` unit-name-safe operation id suffix. */
export function rollbackUnitName(operationId: string): string {
  const safe = operationId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (safe.length === 0) throw new Error("Invalid operation id");
  return `blossom-rollback-${safe}`;
}
