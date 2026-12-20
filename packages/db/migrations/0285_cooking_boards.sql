CREATE TABLE "cooking_boards" (
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"cards" jsonb NOT NULL,
	CONSTRAINT "cooking_boards_org_id_user_id_project_id_pk" PRIMARY KEY("org_id","user_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "cooking_boards" ADD CONSTRAINT "cooking_boards_project_id_issue_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."issue_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cooking_boards" ADD CONSTRAINT "cooking_board_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."organization_members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cooking_boards_project_id_index" ON "cooking_boards" USING btree ("project_id");