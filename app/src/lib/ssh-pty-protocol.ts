/**
 * Minimal browser <-> control-plane PTY protocol for the SSH engine relay.
 * Terminal bytes are base64 in JSON so the same frames work over crossws on
 * Node and Cloudflare. No terminal content is ever audited.
 */

const MAX_FRAME_CHARS = 256 * 1024;

export type SshPtyBrowserFrame =
  | { type: "auth"; password?: string }
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "close" };

export type SshPtyAgentFrame =
  | { type: "output"; data: string }
  | {
      type: "exit";
      code: number | null;
      signal: string | null;
      reason: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseSshPtyBrowserFrame(
  text: string,
): SshPtyBrowserFrame | null {
  if (text.length > MAX_FRAME_CHARS) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.type !== "string") return null;
  switch (value.type) {
    case "auth":
      if (value.password !== undefined && typeof value.password !== "string") {
        return null;
      }
      return {
        type: "auth",
        ...(typeof value.password === "string"
          ? { password: value.password }
          : {}),
      };
    case "input":
      return typeof value.data === "string" &&
        value.data.length <= MAX_FRAME_CHARS
        ? { type: "input", data: value.data }
        : null;
    case "resize":
      return typeof value.cols === "number" && typeof value.rows === "number"
        ? { type: "resize", cols: value.cols, rows: value.rows }
        : null;
    case "close":
      return { type: "close" };
    default:
      return null;
  }
}

export function encodeSshPtyFrame(frame: SshPtyAgentFrame): string {
  return JSON.stringify(frame);
}
