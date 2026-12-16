CREATE TABLE "automation_job" (
	"id" text PRIMARY KEY,
	"playbook_id" text,
	"playbook_slug" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"target_group_ids" jsonb DEFAULT '[]' NOT NULL,
	"target_server_ids" jsonb DEFAULT '[]' NOT NULL,
	"extra_vars_json" jsonb DEFAULT '{}' NOT NULL,
	"check_mode" boolean DEFAULT false NOT NULL,
	"triggered_by_user_id" text,
	"pg_boss_job_id" text,
	"summary_message" text,
	"started_at" timestamp,
	"finished_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_job_event" (
	"id" serial PRIMARY KEY,
	"job_id" text NOT NULL,
	"server_id" text,
	"seq" integer NOT NULL,
	"event_type" text NOT NULL,
	"task_name" text,
	"stdout" text DEFAULT '' NOT NULL,
	"payload_json" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_job_host" (
	"id" text PRIMARY KEY,
	"job_id" text NOT NULL,
	"server_id" text NOT NULL,
	"host_label" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"ok_count" integer DEFAULT 0 NOT NULL,
	"changed_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"unreachable_count" integer DEFAULT 0 NOT NULL,
	"last_task_name" text,
	"last_error" text,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_playbook" (
	"id" text PRIMARY KEY,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"source" text DEFAULT 'custom' NOT NULL,
	"playbook_file" text,
	"yaml_content" text,
	"vars_schema_json" jsonb DEFAULT '{}' NOT NULL,
	"requires_step_up" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_schedule" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"playbook_slug" text NOT NULL,
	"cron_expression" text NOT NULL,
	"target_group_ids" jsonb DEFAULT '[]' NOT NULL,
	"target_server_ids" jsonb DEFAULT '[]' NOT NULL,
	"extra_vars_json" jsonb DEFAULT '{}' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp,
	"created_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "automation_job_status_idx" ON "automation_job" ("status");--> statement-breakpoint
CREATE INDEX "automation_job_created_at_idx" ON "automation_job" ("created_at");--> statement-breakpoint
CREATE INDEX "automation_job_event_job_seq_idx" ON "automation_job_event" ("job_id","seq");--> statement-breakpoint
CREATE INDEX "automation_job_event_created_at_idx" ON "automation_job_event" ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_job_host_job_server_idx" ON "automation_job_host" ("job_id","server_id");--> statement-breakpoint
CREATE INDEX "automation_job_host_job_id_idx" ON "automation_job_host" ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_playbook_slug_idx" ON "automation_playbook" ("slug");--> statement-breakpoint
CREATE INDEX "automation_schedule_enabled_idx" ON "automation_schedule" ("enabled");--> statement-breakpoint
ALTER TABLE "automation_job" ADD CONSTRAINT "automation_job_playbook_id_automation_playbook_id_fkey" FOREIGN KEY ("playbook_id") REFERENCES "automation_playbook"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "automation_job" ADD CONSTRAINT "automation_job_triggered_by_user_id_user_id_fkey" FOREIGN KEY ("triggered_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "automation_job_event" ADD CONSTRAINT "automation_job_event_job_id_automation_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "automation_job"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "automation_job_host" ADD CONSTRAINT "automation_job_host_job_id_automation_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "automation_job"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "automation_job_host" ADD CONSTRAINT "automation_job_host_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "automation_schedule" ADD CONSTRAINT "automation_schedule_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;