CREATE TABLE "worker_orchestration_commands" (
	"parent_task_id" uuid NOT NULL,
	"request_key" text NOT NULL,
	"operation" text NOT NULL,
	"worker_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"result_id" uuid NOT NULL,
	"pending_script" jsonb,
	"script_due_at" timestamp with time zone,
	"script_delivery_error" text,
	CONSTRAINT "worker_orchestration_commands_parent_task_id_request_key_pk" PRIMARY KEY("parent_task_id","request_key")
);
--> statement-breakpoint
ALTER TABLE "worker_orchestration_commands" ADD CONSTRAINT "worker_orchestration_commands_parent_task_id_tasks_id_fk" FOREIGN KEY ("parent_task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_orchestration_commands" ADD CONSTRAINT "worker_orchestration_commands_worker_id_tasks_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "worker_commands_parent_child_idx" ON "worker_orchestration_commands" USING btree ("parent_task_id","operation","worker_id");--> statement-breakpoint
CREATE UNIQUE INDEX "worker_commands_script_idx" ON "worker_orchestration_commands" USING btree ("worker_id","result_id") WHERE "worker_orchestration_commands"."operation" = 'run_script';--> statement-breakpoint
CREATE INDEX "worker_commands_due_idx" ON "worker_orchestration_commands" USING btree ("script_due_at") WHERE "worker_orchestration_commands"."script_due_at" IS NOT NULL;