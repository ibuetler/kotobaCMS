CREATE TYPE "public"."domain_entitlement_status" AS ENUM('requested', 'enabled', 'declined', 'ended');--> statement-breakpoint
CREATE TABLE "custom_domain_entitlements" (
	"site_id" uuid PRIMARY KEY NOT NULL,
	"status" "domain_entitlement_status" NOT NULL,
	"requested_by" uuid,
	"message" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"reason" text
);
--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "verify_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "dns_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "dns_failing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "custom_domain_entitlements" ADD CONSTRAINT "custom_domain_entitlements_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_domain_entitlements" ADD CONSTRAINT "custom_domain_entitlements_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_domain_entitlements" ADD CONSTRAINT "custom_domain_entitlements_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;