CREATE TABLE "host_workload" (
	"id" text PRIMARY KEY,
	"server_id" text NOT NULL,
	"engine" text NOT NULL,
	"instance_key" text DEFAULT 'default' NOT NULL,
	"reconciler" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"desired_version" text,
	"installed_version" text,
	"desired_config_hash" text,
	"applied_config_hash" text,
	"runtime_state" text DEFAULT 'unknown' NOT NULL,
	"reconcile_state" text DEFAULT 'pending' NOT NULL,
	"systemd_unit" text NOT NULL,
	"config_path" text NOT NULL,
	"last_reconciled_at" timestamp,
	"last_job_id" text,
	"last_error" text,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "host_workload_server_engine_instance_unique" UNIQUE("server_id","engine","instance_key"),
	CONSTRAINT "host_workload_reconciler" CHECK ("reconciler" IN ('server-agent', 'ansible-systemd', 'ssh-systemd')),
	CONSTRAINT "host_workload_runtime_state" CHECK ("runtime_state" IN ('unknown', 'installing', 'starting', 'running', 'stopped', 'degraded', 'failed', 'crash_loop')),
	CONSTRAINT "host_workload_reconcile_state" CHECK ("reconcile_state" IN ('synced', 'pending', 'applying', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "gost_hop_endpoint" (
	"id" text PRIMARY KEY,
	"hop_id" text NOT NULL,
	"name" text NOT NULL,
	"server_id" text,
	"dial_address" text NOT NULL,
	"dial_port" integer NOT NULL,
	"listen_address" text DEFAULT '::' NOT NULL,
	"listen_port" integer,
	"connector_type" text DEFAULT 'relay' NOT NULL,
	"dialer_type" text DEFAULT 'mwss' NOT NULL,
	"tls_server_name" text,
	"certificate_id" text,
	"tls_secure" boolean DEFAULT false NOT NULL,
	"transport_options_json" jsonb DEFAULT '{}' NOT NULL,
	"auth_username" text,
	"auth_secret_ciphertext" text,
	CONSTRAINT "gost_hop_endpoint_dial_port_range" CHECK ("dial_port" BETWEEN 1 AND 65535),
	CONSTRAINT "gost_hop_endpoint_listen_port_managed" CHECK (("server_id" IS NULL AND ("listen_port" IS NULL OR "listen_port" BETWEEN 1 AND 65535))
        OR ("server_id" IS NOT NULL AND "listen_port" BETWEEN 1 AND 65535))
);
--> statement-breakpoint
CREATE TABLE "gost_tunnel" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"remark" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"mode" text DEFAULT 'port_relay' NOT NULL,
	"entry_server_id" text NOT NULL,
	"listen_address" text DEFAULT '::' NOT NULL,
	"listen_port" integer NOT NULL,
	"network" text DEFAULT 'both' NOT NULL,
	"handler_type" text DEFAULT 'tcp' NOT NULL,
	"listener_type" text DEFAULT 'tcp' NOT NULL,
	"entry_auth_username" text,
	"entry_auth_secret_ciphertext" text,
	"target_node_id" text,
	"target_address" text,
	"target_port" integer,
	"expose_in_subscription" boolean DEFAULT false NOT NULL,
	"subscription_name" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "gost_tunnel_listen_port_range" CHECK ("listen_port" BETWEEN 1 AND 65535),
	CONSTRAINT "gost_tunnel_mode" CHECK ("mode" IN ('port_relay', 'standalone_service')),
	CONSTRAINT "gost_tunnel_network" CHECK ("network" IN ('tcp', 'udp', 'both')),
	CONSTRAINT "gost_tunnel_target" CHECK (("mode" = 'standalone_service' AND "target_node_id" IS NULL AND "target_address" IS NULL AND "target_port" IS NULL)
        OR ("mode" = 'port_relay' AND (
          ("target_node_id" IS NOT NULL AND "target_address" IS NULL AND "target_port" IS NULL)
          OR ("target_node_id" IS NULL AND "target_address" IS NOT NULL AND "target_port" BETWEEN 1 AND 65535)
        ))),
	CONSTRAINT "gost_tunnel_subscription_expose" CHECK (NOT "expose_in_subscription" OR "target_node_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "gost_tunnel_hop" (
	"id" text PRIMARY KEY,
	"tunnel_id" text NOT NULL,
	"hop_index" integer NOT NULL,
	"name" text NOT NULL,
	"selector_strategy" text DEFAULT 'round' NOT NULL,
	"max_fails" integer DEFAULT 2 NOT NULL,
	"fail_timeout_seconds" integer DEFAULT 30 NOT NULL,
	CONSTRAINT "gost_tunnel_hop_index_unique" UNIQUE("tunnel_id","hop_index"),
	CONSTRAINT "gost_tunnel_hop_index_positive" CHECK ("hop_index" >= 1),
	CONSTRAINT "gost_tunnel_hop_selector" CHECK ("selector_strategy" IN ('round', 'rand', 'fifo'))
);
--> statement-breakpoint
CREATE INDEX "host_workload_server_idx" ON "host_workload" ("server_id");--> statement-breakpoint
CREATE INDEX "host_workload_engine_idx" ON "host_workload" ("engine");--> statement-breakpoint
CREATE INDEX "gost_hop_endpoint_hop_idx" ON "gost_hop_endpoint" ("hop_id");--> statement-breakpoint
CREATE INDEX "gost_hop_endpoint_server_idx" ON "gost_hop_endpoint" ("server_id");--> statement-breakpoint
CREATE INDEX "gost_tunnel_entry_server_idx" ON "gost_tunnel" ("entry_server_id");--> statement-breakpoint
CREATE INDEX "gost_tunnel_target_node_idx" ON "gost_tunnel" ("target_node_id");--> statement-breakpoint
CREATE INDEX "gost_tunnel_hop_tunnel_idx" ON "gost_tunnel_hop" ("tunnel_id");--> statement-breakpoint
ALTER TABLE "host_workload" ADD CONSTRAINT "host_workload_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "host_workload" ADD CONSTRAINT "host_workload_last_job_id_automation_job_id_fkey" FOREIGN KEY ("last_job_id") REFERENCES "automation_job"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "gost_hop_endpoint" ADD CONSTRAINT "gost_hop_endpoint_hop_id_gost_tunnel_hop_id_fkey" FOREIGN KEY ("hop_id") REFERENCES "gost_tunnel_hop"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "gost_hop_endpoint" ADD CONSTRAINT "gost_hop_endpoint_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "gost_hop_endpoint" ADD CONSTRAINT "gost_hop_endpoint_certificate_id_managed_certificate_id_fkey" FOREIGN KEY ("certificate_id") REFERENCES "managed_certificate"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "gost_tunnel" ADD CONSTRAINT "gost_tunnel_entry_server_id_server_id_fkey" FOREIGN KEY ("entry_server_id") REFERENCES "server"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "gost_tunnel" ADD CONSTRAINT "gost_tunnel_target_node_id_node_id_fkey" FOREIGN KEY ("target_node_id") REFERENCES "node"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "gost_tunnel_hop" ADD CONSTRAINT "gost_tunnel_hop_tunnel_id_gost_tunnel_id_fkey" FOREIGN KEY ("tunnel_id") REFERENCES "gost_tunnel"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "listener_claim" DROP CONSTRAINT "listener_claim_owner_kind", ADD CONSTRAINT "listener_claim_owner_kind" CHECK ("owner_kind" IN ('subscriber_inbound', 'peer_inbound', 'port_forward', 'gost_service', 'workload_service'));