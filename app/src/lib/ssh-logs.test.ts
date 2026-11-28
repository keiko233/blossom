import type { SshSession } from "@blossom/contracts/ssh";
import {
  sshJournalQuerySchema,
  sshJournalRecordSchema,
} from "@blossom/contracts/ssh-host-ops";
import { describe, expect, it, vi } from "vitest";

import {
  buildJournalctlCommand,
  followSshJournal,
  JournalLineFramer,
  journalPriorityToLevel,
  parseJournalLine,
  querySshJournal,
  SshJournalError,
} from "./ssh-logs";
import { scriptedSession } from "./ssh-test-session";

const entry = {
  __CURSOR: "s=abc;i=1",
  __REALTIME_TIMESTAMP: "1795953600000000",
  PRIORITY: "4",
  _SYSTEMD_UNIT: "blossom-agent.service",
  SYSLOG_IDENTIFIER: "server-agent",
  _PID: "1234",
  MESSAGE: "hello\u001b[31m world",
};

describe("journalctl command", () => {
  it("quotes every value and never allows shell metacharacters through", () => {
    const query = sshJournalQuerySchema.parse({
      units: ["blossom-agent.service"],
      grep: "x'; rm -rf / #",
      priorityAtMost: 4,
      limit: 50,
    });
    expect(buildJournalctlCommand(query)).toBe(
      "journalctl --no-pager -o json --quiet --lines=50 --unit='blossom-agent.service' --priority=0..4 --grep='x'\\''; rm -rf / #'",
    );
    expect(buildJournalctlCommand(query, { follow: true })).toContain(
      "--follow --lines=0",
    );
    expect(
      sshJournalQuerySchema.safeParse({ units: ["$(reboot).service"] }).success,
    ).toBe(false);
  });

  it("resumes after a cursor", () => {
    const query = sshJournalQuerySchema.parse({ afterCursor: "s=abc;i=1" });
    expect(buildJournalctlCommand(query)).toContain(
      "--after-cursor='s=abc;i=1'",
    );
  });
});

describe("journal records", () => {
  it("normalizes priority, time, ids and strips control characters", () => {
    const record = parseJournalLine(JSON.stringify(entry));
    expect(record).toEqual({
      cursor: "s=abc;i=1",
      time: "2026-11-29T12:00:00.000Z",
      level: "warn",
      unit: "blossom-agent.service",
      identifier: "server-agent",
      pid: 1234,
      text: "hello[31m world",
      truncated: false,
    });
    expect(sshJournalRecordSchema.parse(record)).toEqual(record);
  });

  it("decodes byte-array messages and bounds long text", () => {
    const record = parseJournalLine(
      JSON.stringify({ ...entry, MESSAGE: [104, 105], PRIORITY: "7" }),
    );
    expect(record).toMatchObject({ text: "hi", level: "debug" });
    const long = parseJournalLine(
      JSON.stringify({ ...entry, MESSAGE: "x".repeat(9000) }),
    );
    expect(long).toMatchObject({ truncated: true });
    expect(long?.text).toHaveLength(8192);
    expect(parseJournalLine("not json")).toBeNull();
    expect(
      parseJournalLine(JSON.stringify({ MESSAGE: "no cursor" })),
    ).toBeNull();
    expect(
      parseJournalLine(
        JSON.stringify({ ...entry, __REALTIME_TIMESTAMP: undefined }),
      ),
    ).toBeNull();
    expect(
      parseJournalLine(JSON.stringify({ ...entry, PRIORITY: undefined })),
    ).toMatchObject({ level: "info" });
  });

  it("maps syslog priorities", () => {
    expect([0, 3, 4, 5, 6, 7, null].map(journalPriorityToLevel)).toEqual([
      "error",
      "error",
      "warn",
      "info",
      "info",
      "debug",
      "info",
    ]);
  });

  it("frames follow output across chunks", () => {
    const framer = new JournalLineFramer();
    expect(framer.push('{"a":1}\n{"b"')).toEqual(['{"a":1}']);
    expect(framer.push(":2}\n")).toEqual(['{"b":2}']);
  });
});

describe("querySshJournal", () => {
  it("returns parsed records and treats an empty grep as no results", async () => {
    const session = scriptedSession([
      { match: /--grep/, exitCode: 1, stdout: "" },
      { match: /journalctl/, stdout: `${JSON.stringify(entry)}\ngarbage\n` },
    ]);
    const records = await querySshJournal(
      session as unknown as SshSession,
      sshJournalQuerySchema.parse({}),
    );
    expect(records).toHaveLength(1);
    expect(
      await querySshJournal(
        session as unknown as SshSession,
        sshJournalQuerySchema.parse({ grep: "nothing" }),
      ),
    ).toEqual([]);
  });
});

describe("followSshJournal", () => {
  it("streams framed records over one channel until aborted", async () => {
    const encoder = new TextEncoder();
    const controller = new AbortController();
    let push!: (text: string) => void;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let streamClosed = false;
    const readable = new ReadableStream<Uint8Array>({
      start(stream) {
        streamController = stream;
        push = (text) => stream.enqueue(encoder.encode(text));
      },
    });
    const close = vi.fn(async () => {
      if (streamClosed) return;
      streamClosed = true;
      streamController.close();
    });
    const execStream = vi.fn(async (_command: string) => ({
      readable,
      writable: new WritableStream(),
      close,
      exited: new Promise<{
        exitCode: number | null;
        exitSignal: string | null;
      }>(() => undefined),
    }));
    const records: string[] = [];

    const following = followSshJournal(
      { execStream } as unknown as SshSession,
      sshJournalQuerySchema.parse({
        units: ["blossom-agent.service"],
        priorityAtMost: 4,
      }),
      {
        signal: controller.signal,
        onRecord: (record) => {
          records.push(record.text);
          if (records.length === 2) controller.abort();
        },
      },
    );

    const line = (message: string) =>
      JSON.stringify({ ...entry, __CURSOR: message, MESSAGE: message });
    const one = line("one");
    const two = line("two");
    push(`${one}\n${two.slice(0, 12)}`);
    push(`${two.slice(12)}\n`);
    await following;

    expect(execStream).toHaveBeenCalledTimes(1);
    expect(execStream.mock.calls[0]![0]).toContain(
      "journalctl --no-pager -o json --quiet --follow --lines=0",
    );
    expect(records).toEqual(["one", "two"]);
    expect(close).toHaveBeenCalled();
  });

  it("refuses engines without a streaming exec channel", async () => {
    await expect(
      followSshJournal(
        {} as unknown as SshSession,
        sshJournalQuerySchema.parse({}),
        { signal: new AbortController().signal, onRecord: () => undefined },
      ),
    ).rejects.toBeInstanceOf(SshJournalError);
  });
});
