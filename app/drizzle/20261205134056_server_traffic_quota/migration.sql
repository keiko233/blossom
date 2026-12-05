CREATE TABLE "server_host_traffic_daily" (
	"server_id" text,
	"day" date,
	"rx_bytes" bigint DEFAULT 0 NOT NULL,
	"tx_bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "server_host_traffic_daily_pkey" PRIMARY KEY("server_id","day")
);
--> statement-breakpoint
CREATE TABLE "server_host_traffic_report" (
	"server_id" text,
	"report_id" text,
	"content_hash" text NOT NULL,
	"rx_bytes" bigint NOT NULL,
	"tx_bytes" bigint NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "server_host_traffic_report_pkey" PRIMARY KEY("server_id","report_id")
);
--> statement-breakpoint
CREATE TABLE "server_traffic_cycle" (
	"id" text PRIMARY KEY,
	"server_id" text NOT NULL,
	"period_start" timestamp NOT NULL,
	"period_end" timestamp,
	"rx_bytes" bigint NOT NULL,
	"tx_bytes" bigint NOT NULL,
	"adjustment_bytes" bigint NOT NULL,
	"billed_bytes" bigint NOT NULL,
	"quota_bytes" bigint NOT NULL,
	"billing_mode" text NOT NULL,
	"multiplier" double precision NOT NULL,
	"exhausted" boolean NOT NULL,
	"close_reason" text NOT NULL,
	"archived_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "server_traffic_cycle_server_period_unique" UNIQUE("server_id","period_start"),
	CONSTRAINT "server_traffic_cycle_billed_bytes_check" CHECK ("billed_bytes" >= 0),
	CONSTRAINT "server_traffic_cycle_close_reason_check" CHECK ("close_reason" in ('rollover', 'manual_reset'))
);
--> statement-breakpoint
CREATE TABLE "server_traffic_quota" (
	"server_id" text PRIMARY KEY,
	"quota_bytes" bigint NOT NULL,
	"billing_mode" text DEFAULT 'bidirectional' NOT NULL,
	"multiplier" double precision DEFAULT 1 NOT NULL,
	"interface_mode" text DEFAULT 'auto' NOT NULL,
	"monitored_interfaces" jsonb DEFAULT '[]' NOT NULL,
	"observed_interfaces" jsonb DEFAULT '[]' NOT NULL,
	"reset_period" text DEFAULT 'monthly' NOT NULL,
	"reset_day" integer DEFAULT 1 NOT NULL,
	"reset_timezone" text DEFAULT 'UTC' NOT NULL,
	"current_period_start" timestamp NOT NULL,
	"current_period_end" timestamp,
	"period_rx_bytes" bigint DEFAULT 0 NOT NULL,
	"period_tx_bytes" bigint DEFAULT 0 NOT NULL,
	"adjustment_bytes" bigint DEFAULT 0 NOT NULL,
	"exhausted_action" text DEFAULT 'suspend' NOT NULL,
	"auto_resume_on_reset" boolean DEFAULT true NOT NULL,
	"suspended_at" timestamp,
	"suspend_reason" text,
	"bypass_until_period_end" boolean DEFAULT false NOT NULL,
	"warning_thresholds" jsonb DEFAULT '[80,95]' NOT NULL,
	"last_alert_threshold" integer,
	"last_reported_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "server_traffic_quota_quota_bytes_check" CHECK ("quota_bytes" > 0),
	CONSTRAINT "server_traffic_quota_billing_mode_check" CHECK ("billing_mode" in ('bidirectional', 'outbound', 'inbound', 'max_direction')),
	CONSTRAINT "server_traffic_quota_multiplier_check" CHECK ("multiplier" > 0),
	CONSTRAINT "server_traffic_quota_interface_mode_check" CHECK ("interface_mode" in ('auto', 'explicit')),
	CONSTRAINT "server_traffic_quota_reset_period_check" CHECK ("reset_period" in ('monthly', 'weekly', 'fixed_days', 'none')),
	CONSTRAINT "server_traffic_quota_reset_day_check" CHECK ("reset_day" between 1 and 366),
	CONSTRAINT "server_traffic_quota_period_end_check" CHECK (("reset_period" = 'none') = ("current_period_end" is null)),
	CONSTRAINT "server_traffic_quota_period_rx_bytes_check" CHECK ("period_rx_bytes" >= 0),
	CONSTRAINT "server_traffic_quota_period_tx_bytes_check" CHECK ("period_tx_bytes" >= 0),
	CONSTRAINT "server_traffic_quota_exhausted_action_check" CHECK ("exhausted_action" in ('suspend', 'notify_only')),
	CONSTRAINT "server_traffic_quota_suspend_reason_check" CHECK ("suspend_reason" is null or "suspend_reason" in ('quota_exhausted', 'manual')),
	CONSTRAINT "server_traffic_quota_suspend_pair_check" CHECK (("suspended_at" is null) = ("suspend_reason" is null))
);
--> statement-breakpoint
CREATE INDEX "server_host_traffic_daily_day_idx" ON "server_host_traffic_daily" ("day");--> statement-breakpoint
CREATE INDEX "server_host_traffic_report_created_idx" ON "server_host_traffic_report" ("created_at");--> statement-breakpoint
CREATE INDEX "server_traffic_cycle_server_period_idx" ON "server_traffic_cycle" ("server_id","period_start");--> statement-breakpoint
CREATE INDEX "server_traffic_quota_current_period_end_idx" ON "server_traffic_quota" ("current_period_end");--> statement-breakpoint
CREATE INDEX "server_traffic_quota_suspended_at_idx" ON "server_traffic_quota" ("suspended_at");--> statement-breakpoint
ALTER TABLE "server_host_traffic_daily" ADD CONSTRAINT "server_host_traffic_daily_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "server_host_traffic_report" ADD CONSTRAINT "server_host_traffic_report_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "server_traffic_cycle" ADD CONSTRAINT "server_traffic_cycle_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "server_traffic_quota" ADD CONSTRAINT "server_traffic_quota_server_id_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE;