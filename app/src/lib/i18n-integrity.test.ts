import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { BUILTIN_PLAYBOOKS } from "./automation-builtin-playbooks";

const PLACEHOLDER_RE = /\{[a-zA-Z0-9_]+\}/g;
const HARDCODED_CRUMB_RE = /\bcrumb\s*:\s*\(\)\s*=>\s*["'`]/;
const HARDCODED_ARIA_RE = /\baria-label="(?:Actions|Copy|Generate|Remove)"/;
const HARDCODED_SR_ACTIONS_RE = /<span className="sr-only">Actions<\/span>/;
const HARDCODED_NAV_LABEL_RE = /\b(?:label|title)\s*[:=]\s*"[A-Za-z][^"]*"/;

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "api" || entry.name === "ui") continue;
      collectSourceFiles(full, out);
    } else if (
      /\.(?:ts|tsx)$/.test(entry.name) &&
      !entry.name.includes(".test.") &&
      !entry.name.endsWith(".gen.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("Paraglide locale integrity", () => {
  const messagesDir = fileURLToPath(
    new URL("../../messages/", import.meta.url),
  );
  const en = JSON.parse(
    readFileSync(join(messagesDir, "en.json"), "utf8"),
  ) as Record<string, string>;
  const zh = JSON.parse(
    readFileSync(join(messagesDir, "zh-cn.json"), "utf8"),
  ) as Record<string, string>;

  it("keeps identical key sets in en.json and zh-cn.json", () => {
    const enKeys = Object.keys(en);
    const zhKeys = Object.keys(zh);
    const missingInZh = enKeys.filter((k) => !(k in zh));
    const missingInEn = zhKeys.filter((k) => !(k in en));

    expect(
      missingInZh,
      "Keys present in en.json but missing in zh-cn.json",
    ).toEqual([]);
    expect(
      missingInEn,
      "Keys present in zh-cn.json but missing in en.json",
    ).toEqual([]);
  });

  it("keeps matching interpolation placeholders across locales", () => {
    const mismatches: Array<{ key: string; en: string[]; zh: string[] }> = [];

    for (const key of Object.keys(en)) {
      if (key === "$schema" || !(key in zh)) continue;
      const enVars = [...new Set(en[key]!.match(PLACEHOLDER_RE) ?? [])].sort();
      const zhVars = [...new Set(zh[key]!.match(PLACEHOLDER_RE) ?? [])].sort();
      if (enVars.join(",") !== zhVars.join(",")) {
        mismatches.push({ key, en: enVars, zh: zhVars });
      }
    }

    expect(mismatches).toEqual([]);
  });

  it("defines localized names and descriptions for every built-in playbook", () => {
    for (const playbook of BUILTIN_PLAYBOOKS) {
      const prefix = `admin_automation_playbook_${playbook.slug.replaceAll("-", "_")}`;
      expect(
        en[`${prefix}_name`],
        `${prefix}_name missing in en.json`,
      ).toBeTruthy();
      expect(
        zh[`${prefix}_name`],
        `${prefix}_name missing in zh-cn.json`,
      ).toBeTruthy();
      expect(
        en[`${prefix}_description`],
        `${prefix}_description missing in en.json`,
      ).toBeTruthy();
      expect(
        zh[`${prefix}_description`],
        `${prefix}_description missing in zh-cn.json`,
      ).toBeTruthy();
    }
  });
});

describe("route and component i18n guardrails", () => {
  const routesDir = fileURLToPath(new URL("../routes/", import.meta.url));
  const routeFiles = collectSourceFiles(routesDir);
  const schemaFormFile = fileURLToPath(
    new URL("../components/schema-form/schema-field.tsx", import.meta.url),
  );

  it("forbids hardcoded route breadcrumb strings", () => {
    const offenders: string[] = [];
    for (const file of routeFiles) {
      const src = readFileSync(file, "utf8");
      if (HARDCODED_CRUMB_RE.test(src)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("forbids hardcoded common aria-label and screen-reader action strings", () => {
    const offenders: string[] = [];
    for (const file of [...routeFiles, schemaFormFile]) {
      const src = readFileSync(file, "utf8");
      if (HARDCODED_ARIA_RE.test(src) || HARDCODED_SR_ACTIONS_RE.test(src)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("forbids hardcoded workspace navigation labels and titles", () => {
    const navFiles = [
      "../routes/(admin)/_modules/admin-workspaces.ts",
      "../routes/(admin)/_modules/admin-workspace-sections.ts",
      "../routes/(admin)/admin/automation/route.tsx",
      "../routes/(admin)/admin/servers/_modules/server-tab-bar.tsx",
    ];
    const offenders: string[] = [];

    for (const rel of navFiles) {
      const file = fileURLToPath(new URL(rel, import.meta.url));
      const src = readFileSync(file, "utf8");
      if (HARDCODED_NAV_LABEL_RE.test(src)) offenders.push(rel);
    }

    expect(offenders).toEqual([]);
  });

  it("requires Paraglide imports in localized feature routes", () => {
    const requiredFiles = [
      "../routes/(admin)/admin/automation/route.tsx",
      "../routes/(admin)/admin/automation/index.tsx",
      "../routes/(admin)/admin/automation/schedules.tsx",
      "../routes/(admin)/admin/automation/jobs/$jobId.tsx",
      "../routes/(admin)/admin/servers/index.tsx",
      "../routes/(admin)/admin/servers/groups.tsx",
      "../routes/(admin)/admin/servers/import.tsx",
      "../routes/(admin)/admin/servers/ssh-ca.tsx",
      "../routes/(admin)/admin/servers/_modules/host-rebuild-card.tsx",
      "../routes/(admin)/admin/servers/$serverId/workloads.tsx",
      "../routes/(admin)/admin/networking/route.tsx",
      "../routes/(admin)/admin/networking/tunnels.tsx",
      "../routes/(admin)/admin/networking/_modules/gost-tunnel-dialog.tsx",
      "../routes/(admin)/admin/networking/_modules/gost-tunnel-inspector.tsx",
      "../routes/(admin)/admin/access/route.tsx",
      "../routes/(admin)/admin/operations/route.tsx",
      "../routes/(auth)/auth/mcp-consent.tsx",
    ];
    const offenders: string[] = [];

    for (const rel of requiredFiles) {
      const src = readFileSync(
        fileURLToPath(new URL(rel, import.meta.url)),
        "utf8",
      );
      if (!src.includes("@/paraglide/messages")) offenders.push(rel);
    }

    expect(offenders).toEqual([]);
  });
});
