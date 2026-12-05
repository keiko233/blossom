import { describe, expect, it } from "vitest";

import type { ServerWorkspaceStatus } from "./server-workspace";
import {
  serverWorkspaceStatusContent,
  serverWorkspaceStatusLabel,
  serverWorkspaceStatusTone,
} from "./server-workspace-status";

const STATUSES: readonly ServerWorkspaceStatus[] = [
  "online",
  "agent_offline",
  "runtime_error",
  "config_error",
  "degraded",
  "unknown",
  "disabled",
  "awaiting_installation",
  "traffic_suspended",
];

describe("serverWorkspaceStatusTone", () => {
  it("maps every status to a tone", () => {
    for (const status of STATUSES) {
      expect(serverWorkspaceStatusTone(status)).toBeTruthy();
    }
  });

  it("distinguishes traffic suspension from disabled and offline", () => {
    expect(serverWorkspaceStatusTone("traffic_suspended")).toBe("warning");
    expect(serverWorkspaceStatusTone("disabled")).toBe("muted");
    expect(serverWorkspaceStatusTone("agent_offline")).toBe("danger");
  });
});

describe("serverWorkspaceStatusLabel", () => {
  it("gives every status a translated label", () => {
    for (const status of STATUSES) {
      expect(serverWorkspaceStatusLabel(status)().length).toBeGreaterThan(0);
    }
  });

  it("uses a distinct label for traffic suspension", () => {
    const suspended = serverWorkspaceStatusLabel("traffic_suspended")();
    expect(suspended).not.toBe(serverWorkspaceStatusLabel("disabled")());
    expect(suspended).not.toBe(serverWorkspaceStatusLabel("agent_offline")());
  });
});

describe("serverWorkspaceStatusContent", () => {
  it("combines the label with the tone", () => {
    expect(serverWorkspaceStatusContent("online")).toEqual({
      label: serverWorkspaceStatusLabel("online"),
      tone: "success",
    });
    expect(serverWorkspaceStatusContent("traffic_suspended")).toEqual({
      label: serverWorkspaceStatusLabel("traffic_suspended"),
      tone: "warning",
    });
  });
});
