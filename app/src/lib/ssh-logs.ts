import type { SshSession } from "@blossom/contracts/ssh";
import type {
  SshJournalLevel,
  SshJournalQuery,
  SshJournalRecord,
} from "@blossom/contracts/ssh-host-ops";

import { decodeSshOutput, execText, shellQuote } from "@/lib/ssh-exec";

/**
 * journald over SSH (spec §5.3): `journalctl --no-pager -o json`, sudo-free
 * through the login user's `systemd-journal`/`adm` membership. Every query
 * value is validated by `sshJournalQuerySchema` and shell-quoted; records are
 * normalized and length-bounded before they reach the browser.
 */

const MAX_TEXT_CHARS = 8192;
const MAX_LINE_CHARS = 64 * 1024;

export function buildJournalctlCommand(
  query: SshJournalQuery,
  options: { follow?: boolean } = {},
): string {
  const args = ["journalctl", "--no-pager", "-o", "json", "--quiet"];
  if (options.follow) args.push("--follow", "--lines=0");
  else args.push(`--lines=${query.limit}`);
  for (const unit of query.units) args.push(`--unit=${shellQuote(unit)}`);
  if (query.afterCursor)
    args.push(`--after-cursor=${shellQuote(query.afterCursor)}`);
  else if (query.since)
    args.push(
      `--since=${shellQuote(query.since.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC"))}`,
    );
  if (query.priorityAtMost !== undefined)
    args.push(`--priority=0..${query.priorityAtMost}`);
  if (query.grep) args.push(`--grep=${shellQuote(query.grep)}`);
  return args.join(" ");
}

export function journalPriorityToLevel(
  priority: number | null,
): SshJournalLevel {
  if (priority === null) return "info";
  if (priority <= 3) return "error";
  if (priority === 4) return "warn";
  if (priority === 7) return "debug";
  return "info";
}

function fieldText(value: unknown): string | null {
  if (typeof value === "string") return value;
  // journald encodes non-UTF-8 or binary fields as byte arrays.
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte))) {
    return decodeSshOutput(new Uint8Array(value as number[]));
  }
  return null;
}

export function parseJournalLine(line: string): SshJournalRecord | null {
  if (line.length === 0 || line.length > MAX_LINE_CHARS) return null;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const cursor = fieldText(entry.__CURSOR);
  const realtimeText = fieldText(entry.__REALTIME_TIMESTAMP);
  const realtime = realtimeText === null ? Number.NaN : Number(realtimeText);
  if (!cursor || cursor.length > 512 || !Number.isFinite(realtime)) return null;
  const message = fieldText(entry.MESSAGE) ?? "";
  // Strip terminal control sequences; the browser renders text only.
  const clean = [...message]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return !(code < 9 || (code > 10 && code < 32) || code === 127);
    })
    .join("");
  const priorityText = fieldText(entry.PRIORITY);
  const priority = priorityText === null ? Number.NaN : Number(priorityText);
  const pidText = fieldText(entry._PID);
  const pid = pidText === null ? Number.NaN : Number(pidText);
  const bounded = (value: string | null) =>
    value === null ? null : value.slice(0, 256);
  return {
    cursor,
    time: new Date(Math.floor(realtime / 1000)).toISOString(),
    level: journalPriorityToLevel(Number.isInteger(priority) ? priority : null),
    unit: bounded(fieldText(entry._SYSTEMD_UNIT)),
    identifier: bounded(fieldText(entry.SYSLOG_IDENTIFIER)),
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    text: clean.slice(0, MAX_TEXT_CHARS),
    truncated: clean.length > MAX_TEXT_CHARS,
  };
}

export class SshJournalError extends Error {
  readonly code = "journal_unavailable";
}

/** One bounded query (newest `limit` records, oldest first). */
export async function querySshJournal(
  session: Pick<SshSession, "exec">,
  query: SshJournalQuery,
): Promise<SshJournalRecord[]> {
  const result = await execText(session, buildJournalctlCommand(query), {
    timeoutMs: 20_000,
  });
  // journalctl exits 1 when --grep matches nothing; that is an empty result.
  if (
    result.exitCode !== 0 &&
    !(query.grep && result.exitCode === 1 && result.stdout === "")
  ) {
    throw new SshJournalError(
      "The journal could not be read; is the user in systemd-journal?",
    );
  }
  return result.stdout
    .split("\n")
    .map(parseJournalLine)
    .filter((record): record is SshJournalRecord => record !== null)
    .slice(-query.limit);
}

/** Line framer for a streaming `journalctl --follow`. */
export class JournalLineFramer {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    if (this.buffer.length > MAX_LINE_CHARS) this.buffer = "";
    return lines;
  }
}

/** Follows the journal over one streaming channel until `signal` aborts. */
export async function followSshJournal(
  session: Pick<SshSession, "execStream">,
  query: SshJournalQuery,
  options: { signal: AbortSignal; onRecord(record: SshJournalRecord): void },
): Promise<void> {
  if (!session.execStream) {
    throw new SshJournalError(
      "Live journal follow needs a streaming SSH engine",
    );
  }
  const stream = await session.execStream(
    buildJournalctlCommand(query, { follow: true }),
  );
  const framer = new JournalLineFramer();
  const reader = stream.readable.getReader();
  const onAbort = () => void stream.close().catch(() => undefined);
  options.signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!options.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const line of framer.push(decodeSshOutput(value))) {
        const record = parseJournalLine(line);
        if (record) options.onRecord(record);
      }
    }
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
    await stream.close().catch(() => undefined);
  }
}
