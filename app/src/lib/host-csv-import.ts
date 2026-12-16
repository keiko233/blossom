import { z } from "zod";

export const HOST_GROUP_SLUG_REGEX = /^[a-z][a-z0-9_-]{0,62}$/;
export const HOST_TAG_REGEX = /^[a-zA-Z0-9._:/-]{1,48}$/;
const SAFE_SSH_HOST_REGEX = /^[a-zA-Z0-9._:\-[\]]{1,253}$/;
const SAFE_SSH_USER_REGEX = /^[a-z_][a-z0-9._-]{0,31}$/i;

export const hostCsvRowSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  host: z
    .string()
    .trim()
    .min(1, "Host is required")
    .regex(SAFE_SSH_HOST_REGEX, "Invalid hostname or IP address"),
  port: z.coerce.number().int().min(1).max(65535).default(22),
  username: z
    .string()
    .trim()
    .min(1)
    .regex(SAFE_SSH_USER_REGEX, "Invalid SSH username")
    .default("root"),
  authStrategy: z.enum(["ca", "static_key"]).default("ca"),
  tags: z.array(z.string().regex(HOST_TAG_REGEX, "Invalid tag")).default([]),
  groups: z
    .array(z.string().regex(HOST_GROUP_SLUG_REGEX, "Invalid group slug"))
    .default([]),
  proxyEnabled: z.boolean().default(false),
  remark: z.string().trim().max(500).optional(),
});

export type HostCsvRow = z.infer<typeof hostCsvRowSchema>;

export interface HostCsvParseError {
  line: number;
  message: string;
}

export interface HostCsvParseResult {
  rows: HostCsvRow[];
  errors: HostCsvParseError[];
}

export function normalizeGroupSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function parseCsvLines(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (input[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function parseBooleanCell(raw: string | undefined, fallback: boolean): boolean {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "y"].includes(normalized)) return true;
  if (["0", "false", "no", "n"].includes(normalized)) return false;
  return fallback;
}

function splitListCell(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return [
    ...new Set(
      raw
        .split(/[;|]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

const HEADER_ALIASES: Record<string, string> = {
  name: "name",
  hostname: "host",
  host: "host",
  ip: "host",
  address: "host",
  port: "port",
  ssh_port: "port",
  username: "username",
  user: "username",
  ssh_user: "username",
  auth: "authStrategy",
  auth_strategy: "authStrategy",
  authstrategy: "authStrategy",
  tags: "tags",
  groups: "groups",
  group: "groups",
  proxy: "proxyEnabled",
  proxy_enabled: "proxyEnabled",
  proxyenabled: "proxyEnabled",
  remark: "remark",
  note: "remark",
};

/**
 * Parses a bulk-import CSV of VPS hosts.
 * Expected columns (case-insensitive):
 * `name,host,port,username,authStrategy,tags,groups,proxyEnabled,remark`
 * Multiple tags or groups within one cell are separated by `;` or `|`.
 */
export function parseHostCsv(
  csvText: string,
  options: { defaultProxyEnabled?: boolean; maxRows?: number } = {},
): HostCsvParseResult {
  const defaultProxyEnabled = options.defaultProxyEnabled ?? false;
  const maxRows = options.maxRows ?? 500;
  const rawRows = parseCsvLines(csvText.replace(/^\uFEFF/, ""));
  if (rawRows.length === 0) {
    return { rows: [], errors: [{ line: 1, message: "CSV input is empty" }] };
  }

  const headerCells = rawRows[0]!.map(
    (cell) => HEADER_ALIASES[cell.trim().toLowerCase()] ?? "",
  );
  if (!headerCells.includes("name") || !headerCells.includes("host")) {
    return {
      rows: [],
      errors: [
        {
          line: 1,
          message: "CSV header must include at least `name` and `host` columns",
        },
      ],
    };
  }

  const rows: HostCsvRow[] = [];
  const errors: HostCsvParseError[] = [];
  const seenNames = new Set<string>();
  const seenTargets = new Set<string>();

  for (let i = 1; i < rawRows.length; i += 1) {
    const lineNo = i + 1;
    const cells = rawRows[i]!;
    if (cells.every((cell) => cell.trim() === "")) continue;

    if (rows.length >= maxRows) {
      errors.push({
        line: lineNo,
        message: `Maximum batch size of ${maxRows} hosts exceeded`,
      });
      break;
    }

    const record: Record<string, string> = {};
    for (let col = 0; col < headerCells.length; col += 1) {
      const key = headerCells[col];
      if (key) {
        record[key] = cells[col]?.trim() ?? "";
      }
    }

    const parsed = hostCsvRowSchema.safeParse({
      name: record.name ?? "",
      host: record.host ?? "",
      port: record.port || 22,
      username: record.username || "root",
      authStrategy: record.authStrategy || "ca",
      tags: splitListCell(record.tags),
      groups: splitListCell(record.groups).map(normalizeGroupSlug).filter(Boolean),
      proxyEnabled: parseBooleanCell(record.proxyEnabled, defaultProxyEnabled),
      remark: record.remark || undefined,
    });

    if (!parsed.success) {
      errors.push({
        line: lineNo,
        message: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
      continue;
    }

    const nameKey = parsed.data.name.toLowerCase();
    const targetKey = `${parsed.data.host.toLowerCase()}:${parsed.data.port}`;
    if (seenNames.has(nameKey)) {
      errors.push({
        line: lineNo,
        message: `Duplicate host name "${parsed.data.name}" in CSV`,
      });
      continue;
    }
    if (seenTargets.has(targetKey)) {
      errors.push({
        line: lineNo,
        message: `Duplicate SSH target "${targetKey}" in CSV`,
      });
      continue;
    }
    seenNames.add(nameKey);
    seenTargets.add(targetKey);
    rows.push(parsed.data);
  }

  return { rows, errors };
}

export const HOST_CSV_TEMPLATE = [
  "name,host,port,username,authStrategy,tags,groups,proxyEnabled,remark",
  "tokyo-edge-01,203.0.113.10,22,root,ca,jp;edge,prod-jp;edge,true,Primary Tokyo relay",
  "homelab-nas,10.0.10.20,22,admin,ca,homelab;storage,homelab,false,Pure SSH host without proxy",
].join("\n");
