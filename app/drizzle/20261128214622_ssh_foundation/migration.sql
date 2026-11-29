CREATE TABLE "server_operation_lock" (
	"server_id" text PRIMARY KEY,
	"operation_id" text NOT NULL UNIQUE,
	"operation_type" text NOT NULL,
	"locked_by_user_id" text,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "server_ssh_job" (
	"id" text PRIMARY KEY,
	"server_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"stage" text,
	"progress_payload" jsonb,
	"error_code" text,
	"error_message" text,
	"created_by_user_id" text,
	"started_at" timestamp,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "server_ssh_job_status_check" CHECK ("status" in ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'rolled_back'))
);
--> statement-breakpoint
CREATE TABLE "server_ssh_profile" (
	"server_id" text PRIMARY KEY,
	"ssh_enabled" boolean DEFAULT true NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 22 NOT NULL,
	"username" text DEFAULT 'blossom-ops' NOT NULL,
	"auth_strategy" text DEFAULT 'ca' NOT NULL,
	"ssh_key_id" text,
	"privilege_profile" text DEFAULT 'read_only' NOT NULL,
	"connection_mode" text DEFAULT 'direct' NOT NULL,
	"jump_server_id" text,
	"pinned_host_keys" jsonb DEFAULT '[]' NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"detected_os" text,
	"detected_arch" text,
	"detected_firewall" text,
	"security_audit_snapshot" jsonb,
	"last_connected_at" timestamp,
	"last_error_code" text,
	"last_error_message" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "server_ssh_profile_port_check" CHECK ("port" BETWEEN 1 AND 65535),
	CONSTRAINT "server_ssh_profile_auth_strategy_check" CHECK ("auth_strategy" in ('ca', 'static_key')),
	CONSTRAINT "server_ssh_profile_static_key_check" CHECK ("auth_strategy" <> 'static_key' OR "ssh_key_id" IS NOT NULL),
	CONSTRAINT "server_ssh_profile_privilege_check" CHECK ("privilege_profile" in ('read_only', 'full_sudo')),
	CONSTRAINT "server_ssh_profile_connection_mode_check" CHECK ("connection_mode" in ('browser_direct', 'direct', 'jump_agent', 'jump_ssh')),
	CONSTRAINT "server_ssh_profile_jump_server_check" CHECK ("connection_mode" NOT IN ('jump_agent', 'jump_ssh') OR "jump_server_id" IS NOT NULL),
	CONSTRAINT "server_ssh_profile_not_self_jump_check" CHECK ("jump_server_id" IS NULL OR "jump_server_id" <> "server_id"),
	CONSTRAINT "server_ssh_profile_status_check" CHECK ("status" in ('ready', 'error', 'host_key_mismatch'))
);
--> statement-breakpoint
CREATE TABLE "ssh_ca_key" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"algorithm" text DEFAULT 'ssh-ed25519' NOT NULL,
	"public_key" text NOT NULL,
	"fingerprint_sha256" text NOT NULL UNIQUE,
	"private_key_ciphertext" text NOT NULL,
	"key_id" text NOT NULL,
	"key_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"rotated_at" timestamp,
	"revoked_at" timestamp,
	CONSTRAINT "ssh_ca_key_status_check" CHECK ("status" in ('active', 'previous', 'revoked')),
	CONSTRAINT "ssh_ca_key_version_check" CHECK ("key_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "ssh_gateway" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"egress_ip" text,
	"token_hash" text NOT NULL UNIQUE,
	"token_prefix" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_seen_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ssh_key" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"scope" text NOT NULL,
	"algorithm" text DEFAULT 'ssh-ed25519' NOT NULL,
	"public_key" text NOT NULL,
	"fingerprint_sha256" text NOT NULL UNIQUE,
	"private_key_ciphertext" text NOT NULL,
	"key_id" text NOT NULL,
	"key_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"rotated_at" timestamp,
	CONSTRAINT "ssh_key_scope_check" CHECK ("scope" in ('per_server', 'shared')),
	CONSTRAINT "ssh_key_version_check" CHECK ("key_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "ssh_onboarding_session" (
	"id" text PRIMARY KEY,
	"created_by_user_id" text,
	"name" text NOT NULL,
	"address" text NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 22 NOT NULL,
	"username" text DEFAULT 'blossom-ops' NOT NULL,
	"connection_mode" text DEFAULT 'direct' NOT NULL,
	"jump_server_id" text,
	"privilege_profile" text DEFAULT 'read_only' NOT NULL,
	"auth_strategy" text DEFAULT 'ca' NOT NULL,
	"temp_key_id" text,
	"setup_token_hash" text UNIQUE,
	"pinned_host_keys" jsonb DEFAULT '[]' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ssh_onboarding_session_port_check" CHECK ("port" BETWEEN 1 AND 65535),
	CONSTRAINT "ssh_onboarding_session_connection_mode_check" CHECK ("connection_mode" in ('browser_direct', 'direct', 'jump_agent', 'jump_ssh')),
	CONSTRAINT "ssh_onboarding_session_jump_server_check" CHECK ("connection_mode" NOT IN ('jump_agent', 'jump_ssh') OR "jump_server_id" IS NOT NULL),
	CONSTRAINT "ssh_onboarding_session_privilege_check" CHECK ("privilege_profile" in ('read_only', 'full_sudo')),
	CONSTRAINT "ssh_onboarding_session_auth_strategy_check" CHECK ("auth_strategy" in ('ca', 'static_key'))
);
--> statement-breakpoint
CREATE INDEX "server_ssh_job_server_created_idx" ON "server_ssh_job" ("server_id","created_at");--> statement-breakpoint
CREATE INDEX "server_ssh_profile_jump_server_idx" ON "server_ssh_profile" ("jump_server_id");--> statement-breakpoint
CREATE INDEX "server_ssh_profile_ssh_key_idx" ON "server_ssh_profile" ("ssh_key_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ssh_ca_key_single_active_idx" ON "ssh_ca_key" ("status") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "ssh_onboarding_session_expires_idx" ON "ssh_onboarding_session" ("expires_at");--> statement-breakpoint
ALTER TABLE "server_operation_lock" ADD CONSTRAINT "server_operation_lock_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "server_operation_lock" ADD CONSTRAINT "server_operation_lock_locked_by_user_id_user_id_fkey" FOREIGN KEY ("locked_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "server_ssh_job" ADD CONSTRAINT "server_ssh_job_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "server_ssh_job" ADD CONSTRAINT "server_ssh_job_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "server_ssh_profile" ADD CONSTRAINT "server_ssh_profile_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "server_ssh_profile" ADD CONSTRAINT "server_ssh_profile_ssh_key_id_ssh_key_id_fkey" FOREIGN KEY ("ssh_key_id") REFERENCES "ssh_key"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "server_ssh_profile" ADD CONSTRAINT "server_ssh_profile_jump_server_id_server_id_fkey" FOREIGN KEY ("jump_server_id") REFERENCES "server"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ssh_onboarding_session" ADD CONSTRAINT "ssh_onboarding_session_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ssh_onboarding_session" ADD CONSTRAINT "ssh_onboarding_session_jump_server_id_server_id_fkey" FOREIGN KEY ("jump_server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ssh_onboarding_session" ADD CONSTRAINT "ssh_onboarding_session_temp_key_id_ssh_key_id_fkey" FOREIGN KEY ("temp_key_id") REFERENCES "ssh_key"("id") ON DELETE SET NULL;