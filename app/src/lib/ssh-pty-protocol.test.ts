import { describe, expect, it } from "vitest";

import { encodeSshPtyFrame, parseSshPtyBrowserFrame } from "./ssh-pty-protocol";

describe("parseSshPtyBrowserFrame", () => {
  it("parses auth with and without the ephemeral password", () => {
    expect(parseSshPtyBrowserFrame('{"type":"auth"}')).toEqual({
      type: "auth",
    });
    expect(
      parseSshPtyBrowserFrame('{"type":"auth","password":"fake"}'),
    ).toEqual({ type: "auth", password: "fake" });
  });

  it("parses input, resize and close", () => {
    expect(parseSshPtyBrowserFrame('{"type":"input","data":"aGk="}')).toEqual({
      type: "input",
      data: "aGk=",
    });
    expect(
      parseSshPtyBrowserFrame('{"type":"resize","cols":100,"rows":40}'),
    ).toEqual({ type: "resize", cols: 100, rows: 40 });
    expect(parseSshPtyBrowserFrame('{"type":"close"}')).toEqual({
      type: "close",
    });
  });

  it("rejects malformed, oversized and unknown frames", () => {
    expect(parseSshPtyBrowserFrame("nope")).toBeNull();
    expect(parseSshPtyBrowserFrame('{"type":"nope"}')).toBeNull();
    expect(parseSshPtyBrowserFrame('{"type":"input","data":5}')).toBeNull();
    expect(
      parseSshPtyBrowserFrame(
        `{"type":"input","data":"${"a".repeat(300_000)}"}`,
      ),
    ).toBeNull();
  });
});

describe("encodeSshPtyFrame", () => {
  it("encodes output and exit frames", () => {
    expect(encodeSshPtyFrame({ type: "output", data: "aGk=" })).toBe(
      '{"type":"output","data":"aGk="}',
    );
    expect(
      encodeSshPtyFrame({
        type: "exit",
        code: 0,
        signal: null,
        reason: "closed",
      }),
    ).toContain('"reason":"closed"');
  });
});
