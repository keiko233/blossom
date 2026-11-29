import type { SshSession } from "@blossom/contracts/ssh";

/**
 * Ref-counted per-server SSH connection pool for live viewers (telemetry,
 * logs). Concurrent acquirers share one in-flight connect; the connection
 * closes after the last release plus an idle grace period. Each pooled
 * connection caps concurrently open channels below OpenSSH's default
 * `MaxSessions 10`, queueing excess callers instead of failing.
 */

export const SSH_POOL_IDLE_CLOSE_MS = 30_000;
export const SSH_POOL_MAX_CHANNELS = 8;

export interface PooledSshSession {
  session: SshSession;
  release(): void;
}

class ChannelLimiter {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(private readonly max: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }

  /** Holds a slot until the returned release runs (for long-lived channels). */
  async hold(): Promise<() => void> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiters.shift()?.();
    };
  }
}

/** Wraps a session so every channel counts against `max`. */
export function limitSshChannels(session: SshSession, max: number): SshSession {
  const limiter = new ChannelLimiter(max);
  const holdChannel = async <C extends { close(): Promise<void> }>(
    open: () => Promise<C>,
  ): Promise<C> => {
    const release = await limiter.hold();
    try {
      const channel = await open();
      const close = channel.close.bind(channel);
      return {
        ...channel,
        close: async () => {
          release();
          await close();
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  };
  return {
    exec: (command, options) =>
      limiter.run(() => session.exec(command, options)),
    ...(session.execStream
      ? {
          execStream: (command: string) =>
            holdChannel(() => session.execStream!(command)),
        }
      : {}),
    openPty: (cols, rows) => holdChannel(() => session.openPty(cols, rows)),
    openSftp: () => holdChannel(() => session.openSftp()),
    directTcpip: (host, port) =>
      holdChannel(() => session.directTcpip(host, port)),
    close: () => session.close(),
  };
}

interface PoolEntry {
  refs: number;
  session: Promise<SshSession>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export class SshSessionPool {
  private readonly entries = new Map<string, PoolEntry>();

  constructor(
    private readonly open: (serverId: string) => Promise<SshSession>,
    private readonly options: {
      idleCloseMs?: number;
      maxChannels?: number;
    } = {},
  ) {}

  async acquire(serverId: string): Promise<PooledSshSession> {
    let entry = this.entries.get(serverId);
    if (!entry) {
      const opening = this.open(serverId).then((session) =>
        limitSshChannels(
          session,
          this.options.maxChannels ?? SSH_POOL_MAX_CHANNELS,
        ),
      );
      entry = { refs: 0, session: opening };
      this.entries.set(serverId, entry);
      opening.catch(() => {
        if (this.entries.get(serverId) === entry) this.entries.delete(serverId);
      });
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.refs += 1;
    const current = entry;
    let session: SshSession;
    try {
      session = await current.session;
    } catch (error) {
      current.refs -= 1;
      throw error;
    }
    let released = false;
    return {
      session,
      release: () => {
        if (released) return;
        released = true;
        this.release(serverId, current);
      },
    };
  }

  private release(serverId: string, entry: PoolEntry): void {
    entry.refs -= 1;
    if (entry.refs > 0) return;
    entry.idleTimer = setTimeout(() => {
      if (entry.refs > 0 || this.entries.get(serverId) !== entry) return;
      this.entries.delete(serverId);
      void entry.session
        .then((session) => session.close())
        .catch(() => undefined);
    }, this.options.idleCloseMs ?? SSH_POOL_IDLE_CLOSE_MS);
    (entry.idleTimer as { unref?: () => void }).unref?.();
  }

  /** Drops a broken connection so the next acquire reconnects. */
  invalidate(serverId: string): void {
    const entry = this.entries.get(serverId);
    if (!entry) return;
    this.entries.delete(serverId);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    void entry.session
      .then((session) => session.close())
      .catch(() => undefined);
  }

  size(): number {
    return this.entries.size;
  }
}
