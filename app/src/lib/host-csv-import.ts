import { z } from "zod";

/** Ansible-safe group slug: lowercase alphanumeric + underscore only, no reserved names. */
export const HOST_GROUP_SLUG_REGEX = /^[a-z0-9][a-z0-9_]{0,62}$/;
export const RESERVED_HOST_GROUP_SLUGS = new Set([
  "all",
  "ungrouped",
  "localhost",
]);

/**
 * Strict SSH host target: IPv4, bracketed/unbracketed IPv6, or RFC-1123 hostname.
 * Disallows leading '-' (prevents SSH/Ansible CLI option injection) and control chars.
 */
const SAFE_SSH_HOST_REGEX =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*|\[?[0-9a-fA-F:]+\]?)$/;

/** Matches `app/src/lib/ssh-schemas.ts` portable POSIX username constraint. */
const SAFE_SSH_USER_REGEX = /^[a-z_][a-z0-9_-]{0,31}\$?$/;

/** Rejects ASCII control characters (including NUL, CR, LF, ESC). */
// oxlint-disable-next-line no-control-regex
const NO_CONTROL_CHARS_REGEX = /^[^\x00-\x1f\x7f]*$/;

export const MAX_CSV_BYTES = 256 * 1024;
export const MAX_CSV_LINE_LENGTH = 4096;
export const MAX_CSV_COLUMNS = 32;
export const DEFAULT_MAX_CSV_ROWS = 200;

export const hostCsvRowSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(
        NO_CONTROL_CHARS_REGEX,
        "name must not contain control characters",
      ),
    host: z
      .string()
      .trim()
      .min(1)
      .max(253)
      .regex(
        SAFE_SSH_HOST_REGEX,
        "Invalid SSH host/IP (must be a valid hostname or IP without leading hyphen)",
      ),
    port: z.number().int().min(1).max(65535).default(22),
    username: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(SAFE_SSH_USER_REGEX, "Invalid POSIX SSH username")
      .default("root"),
    // CSV bulk import defaults to static_key; attach an existing shared key at import time.
    authStrategy: z.enum(["static_key", "ca"]).default("static_key"),
    tags: z.array(z.string().trim().min(1).max(48)).max(32).default([]),
    groups: z
      .array(
        z
          .string()
          .regex(HOST_GROUP_SLUG_REGEX, "Invalid Ansible host group slug")
          .refine(
            (slug) => !RESERVED_HOST_GROUP_SLUGS.has(slug),
            "Group slug is reserved by Ansible (all, ungrouped, localhost)",
          ),
      )
      .max(16)
      .default([]),
    proxyEnabled: z.boolean().default(false),
    remark: z
      .string()
      .trim()
      .max(500)
      .regex(
        NO_CONTROL_CHARS_REGEX,
        "remark must not contain control characters",
      )
      .nullable()
      .default(null),
  })
  .strict();

export type HostCsvRow = z.infer<typeof hostCsvRowSchema>;

export interface HostCsvParseError {
  line: number;
  message: string;
}

export interface HostCsvParseResult {
  rows: HostCsvRow[];
  errors: HostCsvParseError[];
}

export const HOST_CSV_TEMPLATE = [
  "name,host,port,username,authStrategy,tags,groups,proxyEnabled,remark",
  "tokyo-edge-01,203.0.113.10,22,root,static_key,jp;edge,prod_tokyo,false,Primary Tokyo VPS",
  "sg-proxy-01,203.0.113.20,2222,root,static_key,sg;proxy,prod_sg;proxy_nodes,true,Singapore proxy node",
].join("\n");

interface ParsedCsvRecord {
  line: number;
  fields: string[];
}

/**
 * Strict RFC-4180 CSV parser with physical line tracking and DoS bounds:
 * - Enforces byte cap, max physical line length, max columns, and max logical rows.
 * - Rejects unterminated quoted fields and unquoted mid-field quotes.
 */
function parseCsvRecords(
  input: string,
  maxLogicalRows: number,
): { records: ParsedCsvRecord[]; fatalError?: HostCsvParseError } {
  const cleaned = input.replace(/^\uFEFF/, "");
  if (cleaned.length > MAX_CSV_BYTES) {
    return {
      records: [],
      fatalError: {
        line: 1,
        message: `CSV payload exceeds maximum size of ${MAX_CSV_BYTES} bytes`,
      },
    };
  }

  const records: ParsedCsvRecord[] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let justClosedQuote = false;
  let physicalLine = 1;
  let recordStartLine = 1;
  let currentLineLength = 0;

  const pushRecord = () => {
    if (row.length > 0 || cell.length > 0) {
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) {
        records.push({ line: recordStartLine, fields: row });
      }
    }
    row = [];
    cell = "";
    justClosedQuote = false;
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    const next = cleaned[i + 1];

    if (ch !== "\r" && ch !== "\n") {
      currentLineLength++;
      if (currentLineLength > MAX_CSV_LINE_LENGTH) {
        return {
          records: [],
          fatalError: {
            line: physicalLine,
            message: `Line exceeds maximum length of ${MAX_CSV_LINE_LENGTH} characters`,
          },
        };
      }
    }

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          cell += '"';
          i++;
          currentLineLength++;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        if (ch === "\n") {
          physicalLine++;
          currentLineLength = 0;
        } else if (ch === "\r" && next !== "\n") {
          physicalLine++;
          currentLineLength = 0;
        }
        cell += ch;
      }
      continue;
    }

    if (justClosedQuote) {
      if (ch === ",") {
        if (row.length + 1 >= MAX_CSV_COLUMNS) {
          return {
            records: [],
            fatalError: {
              line: recordStartLine,
              message: `Row exceeds maximum column count of ${MAX_CSV_COLUMNS}`,
            },
          };
        }
        row.push(cell);
        cell = "";
        justClosedQuote = false;
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && next === "\n") i++;
        pushRecord();
        physicalLine++;
        currentLineLength = 0;
        recordStartLine = physicalLine;
        if (records.length > maxLogicalRows + 1) {
          return {
            records: [],
            fatalError: {
              line: recordStartLine,
              message: `Maximum ${maxLogicalRows} rows per import exceeded`,
            },
          };
        }
        continue;
      }
      if (ch === " " || ch === "\t") {
        continue;
      }
      return {
        records: [],
        fatalError: {
          line: physicalLine,
          message: "Unexpected character after closing quote in CSV field",
        },
      };
    }

    if (ch === '"') {
      if (cell.trim().length > 0) {
        return {
          records: [],
          fatalError: {
            line: physicalLine,
            message: "Unexpected quote inside unquoted CSV field",
          },
        };
      }
      cell = "";
      inQuotes = true;
    } else if (ch === ",") {
      if (row.length + 1 >= MAX_CSV_COLUMNS) {
        return {
          records: [],
          fatalError: {
            line: recordStartLine,
            message: `Row exceeds maximum column count of ${MAX_CSV_COLUMNS}`,
          },
        };
      }
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && next === "\n") i++;
      pushRecord();
      physicalLine++;
      currentLineLength = 0;
      recordStartLine = physicalLine;
      if (records.length > maxLogicalRows + 1) {
        return {
          records: [],
          fatalError: {
            line: recordStartLine,
            message: `Maximum ${maxLogicalRows} rows per import exceeded`,
          },
        };
      }
    } else {
      cell += ch;
    }
  }

  if (inQuotes) {
    return {
      records: [],
      fatalError: {
        line: recordStartLine,
        message: "Unterminated quoted field in CSV",
      },
    };
  }

  pushRecord();
  return { records };
}

function parseBooleanCell(
  value: string | undefined,
  defaultValue: boolean,
): { ok: true; value: boolean } | { ok: false; message: string } {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) return { ok: true, value: defaultValue };
  if (["true", "1", "yes", "y"].includes(normalized)) {
    return { ok: true, value: true };
  }
  if (["false", "0", "no", "n"].includes(normalized)) {
    return { ok: true, value: false };
  }
  return {
    ok: false,
    message: `Invalid boolean value "${value?.trim()}" for proxyEnabled (use true/false/yes/no/1/0)`,
  };
}

function splitListCell(value: string | undefined): string[] {
  if (!value) return [];
  return Array.from(
    new Set(
      value
        .split(/[;|]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

/**
 * Normalizes a group slug to lowercase Ansible-safe snake_case (`_` only).
 * Returns `null` if invalid or reserved.
 */
export function normalizeGroupSlug(raw: string): string | null {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
  if (!slug || !HOST_GROUP_SLUG_REGEX.test(slug)) return null;
  if (RESERVED_HOST_GROUP_SLUGS.has(slug)) return null;
  return slug;
}

const HEADER_ALIASES: Record<string, string> = {
  name: "name",
  hostname: "name",
  host: "host",
  ip: "host",
  address: "host",
  ssh_host: "host",
  port: "port",
  ssh_port: "port",
  username: "username",
  user: "username",
  ssh_user: "username",
  authstrategy: "authStrategy",
  auth_strategy: "authStrategy",
  auth: "authStrategy",
  tags: "tags",
  groups: "groups",
  group: "groups",
  proxyenabled: "proxyEnabled",
  proxy_enabled: "proxyEnabled",
  proxy: "proxyEnabled",
  remark: "remark",
  note: "remark",
  notes: "remark",
};

/**
 * Parses and validates a CSV string of VPS hosts for bulk onboarding.
 * Pure function — safe to run in browser preview and server validation.
 */
export function parseHostCsv(
  csvText: string,
  options?: { defaultProxyEnabled?: boolean; maxRows?: number },
): HostCsvParseResult {
  const defaultProxyEnabled = options?.defaultProxyEnabled ?? false;
  const maxRows = options?.maxRows ?? DEFAULT_MAX_CSV_ROWS;

  const { records, fatalError } = parseCsvRecords(csvText, maxRows);
  if (fatalError) {
    return { rows: [], errors: [fatalError] };
  }
  if (records.length === 0) {
    return { rows: [], errors: [{ line: 1, message: "CSV input is empty" }] };
  }

  const headerRecord = records[0]!;
  const canonicalHeaders: string[] = [];
  const seenHeaders = new Set<string>();
  for (const h of headerRecord.fields) {
    const key = h.trim().toLowerCase();
    const mapped = HEADER_ALIASES[key] ?? key;
    if (mapped && seenHeaders.has(mapped)) {
      return {
        rows: [],
        errors: [
          {
            line: headerRecord.line,
            message: `Duplicate column header mapping to "${mapped}"`,
          },
        ],
      };
    }
    if (mapped) seenHeaders.add(mapped);
    canonicalHeaders.push(mapped);
  }

  if (!seenHeaders.has("name") || !seenHeaders.has("host")) {
    return {
      rows: [],
      errors: [
        {
          line: headerRecord.line,
          message:
            'CSV header must include at least "name" and "host" (or "ip"/"address") columns',
        },
      ],
    };
  }

  const rows: HostCsvRow[] = [];
  const errors: HostCsvParseError[] = [];
  const seenNames = new Set<string>();
  const seenTargets = new Set<string>();

  for (let i = 1; i < records.length; i++) {
    const { line: lineNo, fields } = records[i]!;
    if (i > maxRows) {
      errors.push({
        line: lineNo,
        message: `Maximum ${maxRows} rows per import exceeded`,
      });
      break;
    }

    const record: Record<string, string> = {};
    for (let col = 0; col < canonicalHeaders.length; col++) {
      const header = canonicalHeaders[col];
      if (header) {
        record[header] = (fields[col] ?? "").trim();
      }
    }

    let port = 22;
    if (record.port) {
      if (!/^\d+$/.test(record.port)) {
        errors.push({
          line: lineNo,
          message: `Invalid port "${record.port}" (must be an integer 1-65535)`,
        });
        continue;
      }
      port = Number.parseInt(record.port, 10);
    }

    const proxyBool = parseBooleanCell(
      record.proxyEnabled,
      defaultProxyEnabled,
    );
    if (!proxyBool.ok) {
      errors.push({ line: lineNo, message: proxyBool.message });
      continue;
    }

    const rawGroupTokens = splitListCell(record.groups);
    const normalizedGroups: string[] = [];
    let groupError: string | null = null;
    for (const token of rawGroupTokens) {
      const slug = normalizeGroupSlug(token);
      if (!slug) {
        groupError = `Invalid or reserved host group slug "${token}"`;
        break;
      }
      if (!normalizedGroups.includes(slug)) {
        normalizedGroups.push(slug);
      }
    }
    if (groupError) {
      errors.push({ line: lineNo, message: groupError });
      continue;
    }

    const candidate = {
      name: record.name ?? "",
      host: record.host ?? "",
      port,
      username: record.username || "root",
      authStrategy: (record.authStrategy || "static_key").toLowerCase(),
      tags: splitListCell(record.tags),
      groups: normalizedGroups,
      proxyEnabled: proxyBool.value,
      remark: record.remark ? record.remark : null,
    };

    const parsed = hostCsvRowSchema.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      errors.push({
        line: lineNo,
        message: issue
          ? `${issue.path.join(".") || "row"}: ${issue.message}`
          : "Invalid row",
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
