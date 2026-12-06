ALTER TABLE "tasks" ADD COLUMN "worker_state" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "worker_session_id" uuid;--> statement-breakpoint
CREATE INDEX "tasks_running_workers_idx" ON "tasks" USING btree ("id") WHERE "tasks"."worker_state" = 'running';