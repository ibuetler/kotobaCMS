CREATE TABLE "site_templates" (
	"id" text PRIMARY KEY NOT NULL,
	"builtin" boolean DEFAULT false NOT NULL,
	"name" text,
	"description" text,
	"default_description" text,
	"prompt" text,
	"preview_svg" text,
	"sort_order" integer,
	"hidden" boolean DEFAULT false NOT NULL,
	"files_saved_at" timestamp with time zone,
	"edit_site_id" uuid,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "template_id" text;--> statement-breakpoint
ALTER TABLE "site_templates" ADD CONSTRAINT "site_templates_edit_site_id_sites_id_fk" FOREIGN KEY ("edit_site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_templates" ADD CONSTRAINT "site_templates_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;