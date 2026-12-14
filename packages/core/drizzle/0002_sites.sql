CREATE TYPE "public"."hostname_kind" AS ENUM('platform', 'custom', 'apex_redirect');--> statement-breakpoint
CREATE TYPE "public"."hostname_status" AS ENUM('reserved', 'pending_dns', 'active', 'inactive');--> statement-breakpoint
CREATE TYPE "public"."site_role" AS ENUM('owner', 'editor');--> statement-breakpoint
CREATE TYPE "public"."site_status" AS ENUM('draft', 'pending_approval', 'pending_dns', 'live', 'suspended', 'deleted');--> statement-breakpoint
CREATE TABLE "hostnames" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"hostname" text NOT NULL,
	"kind" "hostname_kind" NOT NULL,
	"status" "hostname_status" DEFAULT 'reserved' NOT NULL,
	"verification_token" text,
	"is_primary" boolean DEFAULT false NOT NULL,
	"dns_checked_at" timestamp with time zone,
	"cert_status" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hostnames_hostname_unique" UNIQUE("hostname")
);
--> statement-breakpoint
CREATE TABLE "site_members" (
	"site_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "site_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"status" "site_status" DEFAULT 'draft' NOT NULL,
	"profile" text NOT NULL,
	"palette" jsonb NOT NULL,
	"content_language" text DEFAULT 'en' NOT NULL,
	"description" text,
	"showcase_opt_in" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "hostnames" ADD CONSTRAINT "hostnames_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_members" ADD CONSTRAINT "site_members_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_members" ADD CONSTRAINT "site_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hostnames_site_idx" ON "hostnames" USING btree ("site_id");--> statement-breakpoint
CREATE UNIQUE INDEX "site_members_pk" ON "site_members" USING btree ("site_id","user_id");--> statement-breakpoint
CREATE INDEX "site_members_user_idx" ON "site_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sites_status_idx" ON "sites" USING btree ("status");