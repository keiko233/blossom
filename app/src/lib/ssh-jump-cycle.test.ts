import { describe, expect, it } from "vitest";

import { wouldCreateSshJumpCycle } from "./ssh-jump-cycle";

const edges = [
  { serverId: "a", jumpServerId: "b" },
  { serverId: "b", jumpServerId: "c" },
  { serverId: "c", jumpServerId: null },
  { serverId: "d", jumpServerId: null },
];

describe("wouldCreateSshJumpCycle", () => {
  it("allows acyclic one-hop and transitive targets", () => {
    expect(wouldCreateSshJumpCycle(edges, "d", "a")).toBe(false);
    expect(wouldCreateSshJumpCycle(edges, "d", null)).toBe(false);
  });

  it("rejects self jumps and every path back to the edited server", () => {
    expect(wouldCreateSshJumpCycle(edges, "d", "d")).toBe(true);
    expect(wouldCreateSshJumpCycle(edges, "a", "c")).toBe(false);
    expect(wouldCreateSshJumpCycle(edges, "d", "a")).toBe(false);
    expect(wouldCreateSshJumpCycle(edges, "c", "a")).toBe(true);
  });

  it("terminates on an existing cycle in corrupt data", () => {
    expect(
      wouldCreateSshJumpCycle(
        [
          { serverId: "x", jumpServerId: "y" },
          { serverId: "y", jumpServerId: "x" },
        ],
        "z",
        "x",
      ),
    ).toBe(true);
  });
});
