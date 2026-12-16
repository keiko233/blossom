CREATE TABLE "host_group" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL UNIQUE,
	"name" text NOT NULL,
	"description" text,
	"parent_id" text,
	"color" text,
	"variables_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "host_group_member" (
	"group_id" text,
	"server_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "host_group_member_pkey" PRIMARY KEY("group_id","server_id")
);
--> statement-breakpoint
DROP TABLE "ssh_gateway";--> statement-breakpoint
ALTER TABLE "server" ADD COLUMN "proxy_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "server" ADD COLUMN "tags" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "server" ADD COLUMN "os_facts" jsonb;--> statement-breakpoint
CREATE INDEX "server_proxy_enabled_idx" ON "server" ("proxy_enabled");--> statement-breakpoint
CREATE INDEX "host_group_parent_id_idx" ON "host_group" ("parent_id");--> statement-breakpoint
CREATE INDEX "host_group_member_server_id_idx" ON "host_group_member" ("server_id");--> statement-breakpoint
ALTER TABLE "host_group" ADD CONSTRAINT "host_group_parent_id_host_group_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "host_group"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "host_group_member" ADD CONSTRAINT "host_group_member_group_id_host_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "host_group"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "host_group_member" ADD CONSTRAINT "host_group_member_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;