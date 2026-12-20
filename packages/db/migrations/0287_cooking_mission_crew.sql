ALTER TABLE "cooking_queue" ADD COLUMN "auto_crew" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cooking_queue" ADD COLUMN "crew" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "cooking_queue" ADD COLUMN "consulted" jsonb DEFAULT '[]'::jsonb NOT NULL;