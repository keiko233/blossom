import { createFileRoute } from "@tanstack/react-router";
import { and, asc, eq, gt } from "drizzle-orm";
import { Client } from "pg";

import { db } from "@/db";
import { automationJob, automationJobEvent } from "@/db/automation-schema";
import { AUTOMATION_EVENTS_CHANNEL } from "@/lib/automation-queue";
import { getAdminSession } from "@/lib/ensure-admin";
import { getServerEnv } from "@/lib/env";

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

        const [job] = await db
          .select({ id: automationJob.id, status: automationJob.status })
          .from(automationJob)
          .where(eq(automationJob.id, params.jobId))
          .limit(1);
        if (!job) {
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
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            let closed = false;
            let heartbeat: ReturnType<typeof setInterval> | undefined;
            let pgClient: Client | null = null;

            const cleanup = async () => {
              if (closed) return;
              closed = true;
              if (heartbeat) clearInterval(heartbeat);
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
              try {
                controller.close();
              } catch {
                // already closed
              }
            };

            request.signal.addEventListener("abort", () => {
              void cleanup();
            });

            const send = (chunk: string) => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                void cleanup();
              }
            };

            // 1. Replay missed events since afterSeq.
            const backlog = await db
              .select()
              .from(automationJobEvent)
              .where(
                and(
                  eq(automationJobEvent.jobId, params.jobId),
                  gt(automationJobEvent.seq, afterSeq),
                ),
              )
              .orderBy(asc(automationJobEvent.seq))
              .limit(1000);

            for (const row of backlog) {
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

            if (
              job.status === "succeeded" ||
              job.status === "failed" ||
              job.status === "cancelled"
            ) {
              send(formatSseFrame("job_done", { status: job.status }));
              await cleanup();
              return;
            }

            // 2. Subscribe to PostgreSQL LISTEN for live worker events.
            try {
              pgClient = new Client({
                connectionString: getServerEnv().DATABASE_URL,
              });
              await pgClient.connect();
              pgClient.on("notification", (msg) => {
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
                  if (parsed.kind === "done") {
                    send(formatSseFrame("job_done", parsed));
                    void cleanup();
                  } else {
                    send(formatSseFrame("job_event", parsed, parsed.seq));
                  }
                } catch {
                  // ignore malformed notifications
                }
              });
              pgClient.on("error", () => {
                void cleanup();
              });
              await pgClient.query(`LISTEN ${AUTOMATION_EVENTS_CHANNEL}`);

              heartbeat = setInterval(() => {
                send(": keepalive\n\n");
              }, 15_000);
            } catch {
              send(
                formatSseFrame("job_error", {
                  error: "Failed to subscribe to live job events",
                }),
              );
              await cleanup();
            }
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
