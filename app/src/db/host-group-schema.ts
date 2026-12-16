import {
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import { server } from "./proxy-schema.ts";
import type { JsonValue } from "@/orpc/proxy/schema";

/**
 * Logical host group mapped directly to an Ansible Inventory `[group]`.
 * Supports optional hierarchical nesting via `parentId` and group-level
 * Ansible variables via `variablesJson` (never store plaintext credentials).
 */
export const hostGroup = pgTable(
  "host_group",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    description: text("description"),
    parentId: text("parent_id").references((): AnyPgColumn => hostGroup.id, {
      onDelete: "set null",
    }),
    color: text("color"),
    variablesJson: jsonb("variables_json")
      .$type<Record<string, JsonValue>>()
      .default({})
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("host_group_parent_id_idx").on(table.parentId)],
);

export type HostGroup = typeof hostGroup.$inferSelect;
export type NewHostGroup = typeof hostGroup.$inferInsert;

/**
 * Many-to-many membership linking hosts (`server.id`) to `host_group`.
 */
export const hostGroupMember = pgTable(
  "host_group_member",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => hostGroup.id, { onDelete: "cascade" }),
    serverId: text("server_id")
      .notNull()
      .references(() => server.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.serverId] }),
    index("host_group_member_server_id_idx").on(table.serverId),
  ],
);

export type HostGroupMember = typeof hostGroupMember.$inferSelect;
export type NewHostGroupMember = typeof hostGroupMember.$inferInsert;
