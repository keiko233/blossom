import { createFileRoute } from "@tanstack/react-router";
import { and, asc, eq, gt } from "drizzle-orm";
import pg from "pg";

import { db } from "@/db";
import { automationJob, automationJobEvent } from "@/db/automation-schema";
import { AUTOMATION_EVENTS_CHANNEL } from "@/lib/automation-queue";
import { getAdminSession } from "@/lib/ensure-admin";
import { getServerEnv } from "@/lib/env";

const { Client } = pg;

const NO_STORE_HEADERS = {
  "cache-control": "private, no-cache, no-store, no-transform",
};

function formatSseFrame(event: string, data: unknown, id?: number): string {
  const lines: string[] = [];
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join("\n")}\n\n`;
}

export const Route = createFileRoute("/api/automation/jobs/$jobId/events")({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        if (!(await getAdminSession())) {
          return new Response(null, { status: 403, headers: NO_STORE_HEADERS });
        }

        const [initialJob] = await db
          .select({ id: automationJob.id, status: automationJob.status })
          .from(automationJob)
          .where(eq(automationJob.id, params.jobId))
          .limit(1);
        if (!initialJob) {
          return new Response(null, { status: 404, headers: NO_STORE_HEADERS });
        }

        const url = new URL(request.url);
        const afterParam =
          request.headers.get("last-event-id") ??
          url.searchParams.get("afterSeq") ??
          "0";
        const parsedAfter = Number.parseInt(afterParam, 10);
        const afterSeq =
          Number.isSafeInteger(parsedAfter) && parsedAfter >= 0
            ? parsedAfter
            : 0;

        const encoder = new TextEncoder();
        let closed = false;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let pgClient: InstanceType<typeof Client> | null = null;

        const cleanup = async (
          controller?: ReadableStreamDefaultController<Uint8Array>,
        ) => {
          if (closed) return;
          closed = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
          if (pgClient) {
            const client = pgClient;
            pgClient = null;
            try {
              await client.query(`UNLISTEN ${AUTOMATION_EVENTS_CHANNEL}`);
            } catch {
              // ignore
            }
            try {
              await client.end();
            } catch {
              // ignore
            }
          }
          if (controller) {
            try {
              controller.close();
            } catch {
              // already closed
            }
          }
        };

        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            if (request.signal.aborted) {
              await cleanup(controller);
              return;
            }
            request.signal.addEventListener("abort", () => {
              void cleanup(controller);
            });

            const send = (chunk: string) => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                void cleanup(controller);
              }
            };

            let lastSentSeq = afterSeq;
            let replaying = true;
            const buffered: Array<{
              kind?: string;
              seq?: number;
              status?: string;
              [key: string]: unknown;
            }> = [];

            const dispatchNotification = (parsed: {
              kind?: string;
              seq?: number;
              status?: string;
              [key: string]: unknown;
            }) => {
              if (parsed.kind === "done") {
                send(formatSseFrame("job_done", parsed));
                void cleanup(controller);
                return;
              }
              if (
                typeof parsed.seq === "number" &&
                parsed.seq <= lastSentSeq
              ) {
                return;
              }
              if (typeof parsed.seq === "number") {
                lastSentSeq = parsed.seq;
              }
              send(formatSseFrame("job_event", parsed, parsed.seq));
            };

            // 1. Subscribe to PostgreSQL LISTEN BEFORE querying backlog so no
            // events or terminal `done` notifications are missed in the gap.
            try {
              const client = new Client({
                connectionString: getServerEnv().DATABASE_URL,
              });
              pgClient = client;
              await client.connect();
              if (closed || request.signal.aborted) {
                await cleanup(controller);
                return;
              }

              client.on("notification", (msg) => {
                if (
                  msg.channel !== AUTOMATION_EVENTS_CHANNEL ||
                  !msg.payload
                ) {
                  return;
                }
                try {
                  const parsed = JSON.parse(msg.payload) as {
                    jobId?: string;
                    kind?: string;
                    seq?: number;
                    status?: string;
                  };
                  if (parsed.jobId !== params.jobId) return;
                  if (replaying) {
                    buffered.push(parsed);
                  } else {
                    dispatchNotification(parsed);
                  }
                } catch {
                  // ignore malformed payloads
                }
              });
              client.on("error", () => {
                void cleanup(controller);
              });

              await client.query(`LISTEN ${AUTOMATION_EVENTS_CHANNEL}`);
              if (closed || request.signal.aborted) {
                await cleanup(controller);
                return;
              }

              // 2. Replay backlog and re-read authoritative job status.
              const [backlog, currentRows] = await Promise.all([
                db
                  .select()
                  .from(automationJobEvent)
                  .where(
                    and(
                      eq(automationJobEvent.jobId, params.jobId),
                      gt(automationJobEvent.seq, afterSeq),
                    ),
                  )
                  .orderBy(asc(automationJobEvent.seq))
                  .limit(1000),
                db
                  .select({ status: automationJob.status })
                  .from(automationJob)
                  .where(eq(automationJob.id, params.jobId))
                  .limit(1),
              ]);
              if (closed || request.signal.aborted) {
                await cleanup(controller);
                return;
              }

              for (const row of backlog) {
                if (row.seq > lastSentSeq) lastSentSeq = row.seq;
                send(
                  formatSseFrame(
                    "job_event",
                    {
                      seq: row.seq,
                      serverId: row.serverId,
                      eventType: row.eventType,
                      taskName: row.taskName,
                      stdout: row.stdout,
                      createdAt: row.createdAt,
                    },
                    row.seq,
                  ),
                );
              }

              const currentStatus = currentRows[0]?.status ?? initialJob.status;
              if (
                currentStatus === "succeeded" ||
                currentStatus === "failed" ||
                currentStatus === "cancelled"
              ) {
                send(formatSseFrame("job_done", { status: currentStatus }));
                await cleanup(controller);
                return;
              }

              // 3. Drain buffered live notifications received during replay.
              replaying = false;
              for (const item of buffered) {
                if (closed) return;
                dispatchNotification(item);
              }
              buffered.length = 0;

              if (!closed) {
                heartbeat = setInterval(() => {
                  send(": keepalive\n\n");
                }, 15_000);
              }
            } catch {
              send(
                formatSseFrame("job_error", {
                  error: "Failed to subscribe to live job events",
                }),
              );
              await cleanup(controller);
            }
          },
          cancel() {
            void cleanup();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            ...NO_STORE_HEADERS,
            "content-type": "text/event-stream; charset=utf-8",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        });
      },
    },
  },
});
