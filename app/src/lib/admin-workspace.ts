/**
 * Route ownership for the admin activity rail. Each workspace owns one
 * canonical `/admin/<workspace>` subtree (Overview owns `/admin` itself), and
 * every pre-workspace admin URL maps to a canonical destination so old
 * bookmarks keep working once their pages move.
 */

export const ADMIN_WORKSPACE_IDS = [
  "overview",
  "servers",
  "automation",
  "networking",
  "access",
  "operations",
] as const;

export type AdminWorkspaceId = (typeof ADMIN_WORKSPACE_IDS)[number];

/**
 * Where a legacy admin URL goes. Node detail URLs carry no server, so the
 * caller resolves the owning server through an authorized lookup.
 */
export type LegacyAdminDestination =
  | { kind: "path"; pathname: string }
  | { kind: "node"; nodeId: string };

const LEGACY_SERVER_TABS: Record<string, string> = {
  nodes: "inbounds",
  outbounds: "outbounds",
  settings: "settings",
  connection: "connection",
  logs: "logs",
  terminal: "terminal",
};

/** Legacy top-level sections that keep their subpaths under a workspace. */
const LEGACY_SECTION_WORKSPACES: Record<string, AdminWorkspaceId> = {
  plans: "access",
  subscriptions: "access",
  redeem: "access",
  users: "access",
  traffic: "operations",
  announcements: "operations",
  audit: "operations",
  mcp: "operations",
  settings: "operations",
};

function adminSegments(pathname: string): string[] | null {
  const segments = pathname.split("/").filter(Boolean);
  return segments[0] === "admin" ? segments.slice(1) : null;
}

function path(...segments: string[]): LegacyAdminDestination {
  return { kind: "path", pathname: `/admin/${segments.join("/")}` };
}

function resolveLegacyProxiesPath(
  rest: string[],
): LegacyAdminDestination | null {
  const [section, id, tab, ...extra] = rest;

  if (section === undefined) {
    return path("servers");
  }

  switch (section) {
    case "servers":
      if (id === undefined || id === "new") {
        return tab === undefined ? path("servers", ...(id ? [id] : [])) : null;
      }
      if (tab === undefined) {
        return path("servers", id, "overview");
      }
      return LEGACY_SERVER_TABS[tab] && extra.length === 0
        ? path("servers", id, LEGACY_SERVER_TABS[tab])
        : null;
    case "nodes":
      if (id === undefined || id === "new") {
        return tab === undefined ? path("servers") : null;
      }
      return tab === undefined ? { kind: "node", nodeId: id } : null;
    case "groups":
      return path("access", "groups", ...rest.slice(1));
    case "certificates":
      return id === undefined ? path("networking", "certificates") : null;
    case "rules":
      return id === undefined ? path("networking", "routing") : null;
    default:
      return null;
  }
}

/**
 * Maps a pre-workspace admin pathname to its canonical destination, or `null`
 * when the pathname is already canonical or unknown. Search parameters are
 * the caller's to allowlist and carry over.
 */
export function resolveLegacyAdminPath(
  pathname: string,
): LegacyAdminDestination | null {
  const segments = adminSegments(pathname);
  if (!segments || segments.length === 0) {
    return null;
  }

  const [section, ...rest] = segments;
  if (section === "proxies") {
    return resolveLegacyProxiesPath(rest);
  }

  const workspace = LEGACY_SECTION_WORKSPACES[section];
  return workspace ? path(workspace, section, ...rest) : null;
}

/**
 * The rail workspace that owns a pathname, or `null` outside `/admin`. Legacy
 * URLs resolve through their canonical destination so the rail stays correct
 * while pages migrate; node detail belongs to Servers.
 */
export function getAdminWorkspace(pathname: string): AdminWorkspaceId | null {
  const legacy = resolveLegacyAdminPath(pathname);
  if (legacy?.kind === "node") {
    return "servers";
  }

  const segments = adminSegments(legacy?.pathname ?? pathname);
  if (!segments) {
    return null;
  }

  return ADMIN_WORKSPACE_IDS.find((id) => id === segments[0]) ?? "overview";
}

function withoutTrailingSlash(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

/**
 * Whether a workspace section link is current, including nested resource
 * routes declared with `prefix`.
 */
export function isAdminWorkspaceSectionActive(
  pathname: string,
  href: string,
  prefix?: string,
): boolean {
  const current = withoutTrailingSlash(pathname);
  const sectionHref = withoutTrailingSlash(href);
  if (current === sectionHref) {
    return true;
  }
  if (!prefix) {
    return false;
  }

  const sectionPrefix = withoutTrailingSlash(prefix);
  return current === sectionPrefix || current.startsWith(`${sectionPrefix}/`);
}

/**
 * Search parameters each canonical page understands, so an old bookmark keeps
 * its filters and pagination without smuggling unrelated or sensitive values
 * into a different page. A key matches its own section and nested resource
 * routes.
 */
const LEGACY_SEARCH_ALLOWLIST: Record<string, readonly string[]> = {
  "/admin/access/users": [
    "page",
    "pageSize",
    "q",
    "role",
    "status",
    "subscription",
    "sort",
    "dir",
  ],
  "/admin/access/subscriptions": [
    "page",
    "pageSize",
    "q",
    "status",
    "stored",
    "plan",
    "expiring",
    "quota",
    "sort",
    "dir",
  ],
  "/admin/access/redeem": [
    "page",
    "pageSize",
    "q",
    "plan",
    "mode",
    "status",
    "sort",
    "dir",
    "codesPage",
    "redemptionsPage",
  ],
  "/admin/operations/traffic": [
    "range",
    "from",
    "to",
    "server",
    "node",
    "plan",
    "user",
    "by",
    "page",
    "pageSize",
    "sort",
    "dir",
  ],
  "/admin/operations/audit": [
    "tab",
    "page",
    "pageSize",
    "actor",
    "action",
    "targetType",
    "targetId",
    "status",
    "from",
    "to",
    "dir",
  ],
};

function allowedSearchParams(pathname: string): readonly string[] {
  let match: readonly string[] = [];
  let matchLength = 0;

  for (const [prefix, keys] of Object.entries(LEGACY_SEARCH_ALLOWLIST)) {
    if (
      (pathname === prefix || pathname.startsWith(`${prefix}/`)) &&
      prefix.length > matchLength
    ) {
      match = keys;
      matchLength = prefix.length;
    }
  }

  return match;
}

/**
 * Keeps only the destination page's allowlisted search parameters. Values
 * stay as strings so the destination's own schema validates them.
 */
export function filterLegacyAdminSearch(
  pathname: string,
  search: URLSearchParams,
): Record<string, string> {
  const allowed = allowedSearchParams(pathname);
  const filtered: Record<string, string> = {};

  for (const key of allowed) {
    const value = search.get(key);
    if (value !== null) {
      filtered[key] = value;
    }
  }

  return filtered;
}
