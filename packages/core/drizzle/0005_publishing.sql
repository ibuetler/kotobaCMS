CREATE TYPE "public"."publish_status" AS ENUM('pending_approval', 'published', 'rejected', 'superseded');--> statement-breakpoint
CREATE TABLE "publishes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"n" integer NOT NULL,
	"commit" text NOT NULL,
	"status" "publish_status" NOT NULL,
	"published_by" uuid,
	"approved_by" uuid,
	"reviewed_at" timestamp with time zone,
	"reject_reason" text,
	"re_review" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "dns_error" text;--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "cert_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "cert_issued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "cert_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "cert_error" text;--> statement-breakpoint
ALTER TABLE "hostnames" ADD COLUMN "activated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "re_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "live_publish_n" integer;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "showcase_hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "thumbnail_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "publishes" ADD CONSTRAINT "publishes_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publishes" ADD CONSTRAINT "publishes_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publishes" ADD CONSTRAINT "publishes_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "publishes_site_n_idx" ON "publishes" USING btree ("site_id","n");--> statement-breakpoint
CREATE INDEX "publishes_status_idx" ON "publishes" USING btree ("status");