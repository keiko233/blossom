import type { GostTransportOptions } from "@blossom/contracts/gost";
import type {
  GostConnectorType,
  GostDialerType,
  GostHandlerType,
  GostListenerType,
  GostNetwork,
  GostSelectorStrategy,
  GostTunnelMode,
} from "@blossom/domain/gost-tunnel";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

import { managedCertificate, node, server } from "./proxy-schema";

/**
 * High-level GOST v3 tunnel or standalone proxy service anchored at an entry
 * host (`entry_server_id`). Its entry `listen_port` is reserved in
 * `listener_claim` (`owner_kind = 'gost_service'`, `owner_id = id`).
 *
 * When `target_node_id` references a Blossom sing-box subscriber `node` and
 * `expose_in_subscription = true`, the Publish Gate projects the entry host's
 * endpoint into subscriber configs once every participating GOST workload and
 * the exit sing-box revision have converged.
 */
export const gostTunnel = pgTable(
  "gost_tunnel",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    remark: text("remark"),
    enabled: boolean("enabled").default(true).notNull(),
    mode: text("mode").$type<GostTunnelMode>().default("port_relay").notNull(),
    entryServerId: text("entry_server_id")
      .notNull()
      .references(() => server.id, { onDelete: "restrict" }),
    listenAddress: text("listen_address").default("::").notNull(),
    listenPort: integer("listen_port").notNull(),
    network: text("network").$type<GostNetwork>().default("both").notNull(),
    handlerType: text("handler_type")
      .$type<GostHandlerType>()
      .default("tcp")
      .notNull(),
    listenerType: text("listener_type")
      .$type<GostListenerType>()
      .default("tcp")
      .notNull(),
    entryAuthUsername: text("entry_auth_username"),
    entryAuthSecretCiphertext: text("entry_auth_secret_ciphertext"),
    targetNodeId: text("target_node_id").references(() => node.id, {
      onDelete: "restrict",
    }),
    targetAddress: text("target_address"),
    targetPort: integer("target_port"),
    exposeInSubscription: boolean("expose_in_subscription")
      .default(false)
      .notNull(),
    subscriptionName: text("subscription_name"),
    revision: integer("revision").default(1).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("gost_tunnel_entry_server_idx").on(table.entryServerId),
    index("gost_tunnel_target_node_idx").on(table.targetNodeId),
    check(
      "gost_tunnel_listen_port_range",
      sql`${table.listenPort} BETWEEN 1 AND 65535`,
    ),
    check(
      "gost_tunnel_mode",
      sql`${table.mode} IN ('port_relay', 'standalone_service')`,
    ),
    check(
      "gost_tunnel_network",
      sql`${table.network} IN ('tcp', 'udp', 'both')`,
    ),
    check(
      "gost_tunnel_target",
      sql`(${table.mode} = 'standalone_service' AND ${table.targetNodeId} IS NULL AND ${table.targetAddress} IS NULL AND ${table.targetPort} IS NULL)
        OR (${table.mode} = 'port_relay' AND (
          (${table.targetNodeId} IS NOT NULL AND ${table.targetAddress} IS NULL AND ${table.targetPort} IS NULL)
          OR (${table.targetNodeId} IS NULL AND ${table.targetAddress} IS NOT NULL AND ${table.targetPort} BETWEEN 1 AND 65535)
        ))`,
    ),
    check(
      "gost_tunnel_subscription_expose",
      sql`NOT ${table.exposeInSubscription} OR ${table.targetNodeId} IS NOT NULL`,
    ),
  ],
);

/**
 * Ordered hop in a GOST v3 forwarding `chain` (`hop_index >= 1`). Multiple
 * endpoints within one hop enable load balancing and failover via `selector`.
 */
export const gostTunnelHop = pgTable(
  "gost_tunnel_hop",
  {
    id: text("id").primaryKey(),
    tunnelId: text("tunnel_id")
      .notNull()
      .references(() => gostTunnel.id, { onDelete: "cascade" }),
    hopIndex: integer("hop_index").notNull(),
    name: text("name").notNull(),
    selectorStrategy: text("selector_strategy")
      .$type<GostSelectorStrategy>()
      .default("round")
      .notNull(),
    maxFails: integer("max_fails").default(2).notNull(),
    failTimeoutSeconds: integer("fail_timeout_seconds").default(30).notNull(),
  },
  (table) => [
    unique("gost_tunnel_hop_index_unique").on(table.tunnelId, table.hopIndex),
    index("gost_tunnel_hop_tunnel_idx").on(table.tunnelId),
    check("gost_tunnel_hop_index_positive", sql`${table.hopIndex} >= 1`),
    check(
      "gost_tunnel_hop_selector",
      sql`${table.selectorStrategy} IN ('round', 'rand', 'fifo')`,
    ),
  ],
);

/**
 * One upstream node inside a GOST v3 hop (`Connector` + `Dialer`).
 * When `server_id` is non-null, Blossom manages both ends: it reserves
 * `listen_port` on `server_id` in `listener_claim` and compiles the matching
 * GOST `relay` listener service onto that host automatically.
 */
export const gostHopEndpoint = pgTable(
  "gost_hop_endpoint",
  {
    id: text("id").primaryKey(),
    hopId: text("hop_id")
      .notNull()
      .references(() => gostTunnelHop.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    serverId: text("server_id").references(() => server.id, {
      onDelete: "restrict",
    }),
    dialAddress: text("dial_address").notNull(),
    dialPort: integer("dial_port").notNull(),
    listenAddress: text("listen_address").default("::").notNull(),
    listenPort: integer("listen_port"),
    connectorType: text("connector_type")
      .$type<GostConnectorType>()
      .default("relay")
      .notNull(),
    dialerType: text("dialer_type")
      .$type<GostDialerType>()
      .default("mwss")
      .notNull(),
    tlsServerName: text("tls_server_name"),
    certificateId: text("certificate_id").references(
      () => managedCertificate.id,
      { onDelete: "restrict" },
    ),
    tlsSecure: boolean("tls_secure").default(false).notNull(),
    transportOptionsJson: jsonb("transport_options_json")
      .$type<GostTransportOptions>()
      .default({})
      .notNull(),
    authUsername: text("auth_username"),
    authSecretCiphertext: text("auth_secret_ciphertext"),
  },
  (table) => [
    index("gost_hop_endpoint_hop_idx").on(table.hopId),
    index("gost_hop_endpoint_server_idx").on(table.serverId),
    check(
      "gost_hop_endpoint_dial_port_range",
      sql`${table.dialPort} BETWEEN 1 AND 65535`,
    ),
    check(
      "gost_hop_endpoint_listen_port_managed",
      sql`(${table.serverId} IS NULL AND (${table.listenPort} IS NULL OR ${table.listenPort} BETWEEN 1 AND 65535))
        OR (${table.serverId} IS NOT NULL AND ${table.listenPort} BETWEEN 1 AND 65535)`,
    ),
  ],
);

export type GostTunnel = typeof gostTunnel.$inferSelect;
export type NewGostTunnel = typeof gostTunnel.$inferInsert;
export type GostTunnelHop = typeof gostTunnelHop.$inferSelect;
export type GostHopEndpoint = typeof gostHopEndpoint.$inferSelect;
