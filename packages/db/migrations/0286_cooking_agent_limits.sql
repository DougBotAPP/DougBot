CREATE TABLE "cooking_agent_limits" (
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"max_projects" integer NOT NULL,
	CONSTRAINT "cooking_agent_limits_org_id_user_id_agent_id_pk" PRIMARY KEY("org_id","user_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "cooking_folders" (
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"folder_id" text NOT NULL,
	CONSTRAINT "cooking_folders_org_id_user_id_project_id_pk" PRIMARY KEY("org_id","user_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "cooking_agent_limits" ADD CONSTRAINT "cooking_agent_limits_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cooking_agent_limits" ADD CONSTRAINT "cooking_limit_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."organization_members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cooking_folders" ADD CONSTRAINT "cooking_folders_project_id_issue_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."issue_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cooking_folders" ADD CONSTRAINT "cooking_folder_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."organization_members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cooking_agent_limits_agent_id_index" ON "cooking_agent_limits" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "cooking_folders_project_id_index" ON "cooking_folders" USING btree ("project_id");