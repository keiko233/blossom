import type { SshExecStream, SshSession } from "@blossom/contracts/ssh";
import { sshHostTelemetrySampleSchema } from "@blossom/contracts/ssh-host-ops";
import { describe, expect, it, vi } from "vitest";

import {
  parseProcSample,
  ProcSampleFramer,
  runSshMetricsStream,
  SshHostTelemetryComputer,
  sshMetricsStreamCommand,
} from "./ssh-metrics";
import { SshSessionPool } from "./ssh-session-pool";

function block(options: {
  uptime: number;
  busy: number;
  idle: number;
  rx: number;
  tx: number;
}): string {
  return [
    `${options.uptime}.00 1000.00`,
    `cpu  ${options.busy} 0 0 ${options.idle} 0 0 0 0 0 0`,
    "MemTotal:        2048000 kB",
    "MemAvailable:    1024000 kB",
    `    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0`,
    `  eth0: ${options.rx} 10 0 0 0 0 0 0 ${options.tx} 10 0 0 0 0 0 0`,
    "/dev/vda1 10000 4000 6000 40% /",
  ].join("\n");
}

describe("proc sample parsing", () => {
  it("sums non-loopback interfaces and reads memory and disk", () => {
    expect(
      parseProcSample(
        block({ uptime: 100, busy: 100, idle: 900, rx: 5000, tx: 7000 }),
      ),
    ).toEqual({
      uptimeSeconds: 100,
      cpuTotal: 1000,
      cpuIdle: 900,
      memTotalBytes: 2048000 * 1024,
      memAvailableBytes: 1024000 * 1024,
      rxBytes: 5000,
      txBytes: 7000,
      interfaces: ["eth0"],
      diskUsedBytes: 4000 * 1024,
      diskTotalBytes: 10000 * 1024,
    });
    expect(parseProcSample("garbage")).toBeNull();
  });

  it("frames samples across arbitrary chunk boundaries", () => {
    const framer = new ProcSampleFramer();
    const text = `noise\n@@sample\nA\n@@end\n@@sample\nB\n@@end\n`;
    const blocks = [...text].flatMap((character) => framer.push(character));
    expect(blocks).toEqual(["A", "B"]);
  });
});

describe("telemetry computer", () => {
  it("emits ssh-host scoped samples with rates after the second sample", () => {
    const computer = new SshHostTelemetryComputer("srv-1");
    const first = computer.next(
      parseProcSample(
        block({ uptime: 100, busy: 100, idle: 900, rx: 0, tx: 0 }),
      )!,
      new Date("2026-11-29T12:00:00Z"),
    );
    expect(first.networkScope).toBe("ssh-host");
    expect(first.scopeKey).toMatch(/^ssh-host:srv-1:/);
    expect(first.network).toBeNull();
    expect(first.cpuPercent).toBeNull();
    const second = computer.next(
      parseProcSample(
        block({ uptime: 102, busy: 150, idle: 1050, rx: 4000, tx: 2000 }),
      )!,
      new Date("2026-11-29T12:00:02Z"),
    );
    expect(second.cpuPercent).toBeCloseTo(25);
    expect(second.network).toEqual({
      rxBytesPerSecond: 2000,
      txBytesPerSecond: 1000,
      windowMs: 2000,
    });
    expect(second.memory).toEqual({
      used: 1024000 * 1024,
      total: 2048000 * 1024,
    });
    expect(sshHostTelemetrySampleSchema.parse(second)).toEqual(second);
    expect(second.scopeKey).toBe(first.scopeKey);
  });

  it("starts a new series after a reboot", () => {
    const computer = new SshHostTelemetryComputer("srv-1");
    computer.next(
      parseProcSample(block({ uptime: 5000, busy: 1, idle: 1, rx: 9, tx: 9 }))!,
      new Date(0),
    );
    const after = computer.next(
      parseProcSample(block({ uptime: 10, busy: 1, idle: 1, rx: 0, tx: 0 }))!,
      new Date(2000),
    );
    expect(after.network).toBeNull();
  });
});

describe("runSshMetricsStream", () => {
  it("uses one streaming channel and never writes history", async () => {
    const encoder = new TextEncoder();
    const controller = new AbortController();
    let push!: (text: string) => void;
    const readable = new ReadableStream<Uint8Array>({
      start(stream) {
        push = (text) => stream.enqueue(encoder.encode(text));
      },
    });
    const stream: SshExecStream = {
      readable,
      writable: new WritableStream(),
      close: vi.fn(async () => undefined),
      exited: new Promise(() => undefined),
    };
    const execStream = vi.fn(async (_command: string) => stream);
    const exec = vi.fn();
    const samples: unknown[] = [];
    let tick = 0;
    const running = runSshMetricsStream(
      { exec, execStream } as unknown as SshSession,
      {
        serverId: "srv-1",
        signal: controller.signal,
        now: () => new Date(Date.UTC(2026, 10, 29, 12, 0, 2 * tick++)),
        onSample: (sample) => {
          samples.push(sample);
          if (samples.length === 2) controller.abort();
        },
      },
    );
    push(
      `@@sample\n${block({ uptime: 100, busy: 100, idle: 900, rx: 0, tx: 0 })}\n@@end\n`,
    );
    push(
      `@@sample\n${block({ uptime: 102, busy: 150, idle: 1050, rx: 10, tx: 10 })}\n@@end\n`,
    );
    await running;
    expect(execStream).toHaveBeenCalledTimes(1);
    expect(execStream.mock.calls[0]![0]).toBe(sshMetricsStreamCommand(2));
    expect(exec).not.toHaveBeenCalled();
    expect(samples).toHaveLength(2);
    expect(stream.close).toHaveBeenCalled();
  });

  it("falls back to periodic exec on engines without streaming", async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const exec = vi.fn(async () => ({
      exitCode: 0,
      exitSignal: null,
      stdout: encoder.encode(
        `@@sample\n${block({ uptime: 100, busy: 1, idle: 1, rx: 0, tx: 0 })}\n@@end\n`,
      ),
      stderr: new Uint8Array(),
    }));
    let calls = 0;
    await runSshMetricsStream({ exec } as unknown as SshSession, {
      serverId: "srv-1",
      signal: controller.signal,
      onSample: () => undefined,
      sleep: async () => {
        calls += 1;
        if (calls === 3) controller.abort();
      },
    });
    expect(exec).toHaveBeenCalledTimes(3);
  });
});

describe("SshSessionPool", () => {
  function fakeSession(): SshSession & { closed: number } {
    const session = {
      closed: 0,
      exec: vi.fn(async () => ({
        exitCode: 0,
        exitSignal: null,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      })),
      openPty: vi.fn(),
      openSftp: vi.fn(async () => ({
        readable: new ReadableStream(),
        writable: new WritableStream(),
        close: async () => undefined,
      })),
      directTcpip: vi.fn(),
      async close() {
        session.closed += 1;
      },
    };
    return session as unknown as SshSession & { closed: number };
  }

  it("shares one connection between concurrent viewers and closes after idle", async () => {
    vi.useFakeTimers();
    try {
      const underlying = fakeSession();
      const open = vi.fn(async () => underlying);
      const pool = new SshSessionPool(open, { idleCloseMs: 1000 });
      const [a, b] = await Promise.all([
        pool.acquire("srv-1"),
        pool.acquire("srv-1"),
      ]);
      expect(open).toHaveBeenCalledTimes(1);
      a.release();
      await vi.advanceTimersByTimeAsync(2000);
      expect(underlying.closed).toBe(0);
      b.release();
      b.release();
      await vi.advanceTimersByTimeAsync(999);
      expect(underlying.closed).toBe(0);
      const c = await pool.acquire("srv-1");
      expect(open).toHaveBeenCalledTimes(1);
      c.release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(underlying.closed).toBe(1);
      expect(pool.size()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets failed connects and caps open channels", async () => {
    const pool = new SshSessionPool(
      vi
        .fn()
        .mockRejectedValueOnce(new Error("refused"))
        .mockResolvedValue(fakeSession()),
      { maxChannels: 1 },
    );
    await expect(pool.acquire("srv-1")).rejects.toThrow("refused");
    const { session } = await pool.acquire("srv-1");
    const first = await session.openSftp();
    let second = false;
    const pending = session.openSftp().then((channel) => {
      second = true;
      return channel;
    });
    await Promise.resolve();
    expect(second).toBe(false);
    await first.close();
    await pending;
    expect(second).toBe(true);
  });
});
