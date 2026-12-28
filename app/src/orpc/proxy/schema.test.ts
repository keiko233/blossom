import { describe, expect, it } from "vitest";

import { BLOSSOM_VLESS_FLOW_SETTING_KEY } from "@/lib/singbox-crypto-helpers";

import { parseNodeSettings } from "./schema";

describe("parseNodeSettings", () => {
  it("preserves valid VLESS blossom_user_flow alongside validated sing-box settings", () => {
    const parsed = parseNodeSettings("vless", {
      [BLOSSOM_VLESS_FLOW_SETTING_KEY]: "xtls-rprx-vision",
      tls: {
        enabled: true,
      },
    });

    expect(parsed).toMatchObject({
      [BLOSSOM_VLESS_FLOW_SETTING_KEY]: "xtls-rprx-vision",
      tls: { enabled: true },
    });
  });

  it("strips invalid VLESS blossom_user_flow values", () => {
    const parsed = parseNodeSettings("vless", {
      [BLOSSOM_VLESS_FLOW_SETTING_KEY]: "xtls-rprx-direct",
    });

    expect(BLOSSOM_VLESS_FLOW_SETTING_KEY in parsed).toBe(false);
  });

  it("strips blossom_user_flow on non-VLESS protocols", () => {
    const parsed = parseNodeSettings("trojan", {
      [BLOSSOM_VLESS_FLOW_SETTING_KEY]: "xtls-rprx-vision",
      tls: {
        enabled: true,
      },
    });

    expect(BLOSSOM_VLESS_FLOW_SETTING_KEY in parsed).toBe(false);
    expect(parsed).toMatchObject({ tls: { enabled: true } });
  });

  it("rejects unsupported protocols", () => {
    expect(() => parseNodeSettings("not-a-protocol", {})).toThrow(
      "Unsupported protocol",
    );
  });
});
