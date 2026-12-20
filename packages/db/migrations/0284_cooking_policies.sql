CREATE TABLE "cooking_policies" (
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"agent_ids" jsonb NOT NULL,
	"group_ids" jsonb NOT NULL,
	"order" text NOT NULL,
	"concurrency" integer NOT NULL,
	CONSTRAINT "cooking_policies_org_id_user_id_project_id_pk" PRIMARY KEY("org_id","user_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "cooking_queue" ADD COLUMN "manual_position" bigint;--> statement-breakpoint
ALTER TABLE "cooking_policies" ADD CONSTRAINT "cooking_policies_project_id_issue_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."issue_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cooking_policies" ADD CONSTRAINT "cooking_policy_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."organization_members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cooking_policies_project_id_index" ON "cooking_policies" USING btree ("project_id");