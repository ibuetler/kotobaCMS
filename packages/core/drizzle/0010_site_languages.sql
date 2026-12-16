ALTER TYPE "public"."ai_run_kind" ADD VALUE 'languages';--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "extra_languages" text[] DEFAULT '{}'::text[] NOT NULL;