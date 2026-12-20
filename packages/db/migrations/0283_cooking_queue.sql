CREATE TABLE "cooking_queue" (
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"mission_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"position" bigint GENERATED ALWAYS AS IDENTITY (sequence name "cooking_queue_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	CONSTRAINT "cooking_queue_org_id_user_id_mission_id_pk" PRIMARY KEY("org_id","user_id","mission_id")
);--> statement-breakpoint
ALTER TABLE "cooking_queue" ADD CONSTRAINT "cooking_queue_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cooking_queue" ADD CONSTRAINT "cooking_queue_project_id_issue_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."issue_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cooking_queue" ADD CONSTRAINT "cooking_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."organization_members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cooking_queue_mission_id_index" ON "cooking_queue" USING btree ("mission_id");--> statement-breakpoint
CREATE INDEX "cooking_queue_project_id_index" ON "cooking_queue" USING btree ("project_id");
