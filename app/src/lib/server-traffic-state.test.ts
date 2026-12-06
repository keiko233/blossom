import { describe, expect, it } from "vitest";

import type { ServerTrafficState } from "./server-traffic-schema";
import { isTrafficSuspended, trafficStateTone } from "./server-traffic-state";

const STATES: readonly ServerTrafficState[] = [
  "ok",
  "warning",
  "exhausted",
  "suspended_quota",
  "suspended_manual",
  "bypassed",
  "notify_only_exhausted",
];

describe("trafficStateTone", () => {
  it("maps every state to its semantic tone", () => {
    expect(trafficStateTone("ok")).toBe("success");
    expect(trafficStateTone("warning")).toBe("warning");
    expect(trafficStateTone("exhausted")).toBe("danger");
    expect(trafficStateTone("suspended_quota")).toBe("danger");
    expect(trafficStateTone("suspended_manual")).toBe("warning");
    expect(trafficStateTone("bypassed")).toBe("info");
    expect(trafficStateTone("notify_only_exhausted")).toBe("warning");
  });

  it("returns a tone for every state", () => {
    for (const state of STATES) {
      expect(trafficStateTone(state)).toBeTruthy();
    }
  });
});

describe("isTrafficSuspended", () => {
  it("only treats suspension states as stopped serving", () => {
    expect(isTrafficSuspended("suspended_quota")).toBe(true);
    expect(isTrafficSuspended("suspended_manual")).toBe(true);
    expect(isTrafficSuspended("exhausted")).toBe(false);
    expect(isTrafficSuspended("bypassed")).toBe(false);
    expect(isTrafficSuspended("ok")).toBe(false);
  });
});
