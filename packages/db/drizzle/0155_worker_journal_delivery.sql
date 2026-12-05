CREATE TABLE "worker_journal_events" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"payload" text NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "worker_orchestration_commands" DROP CONSTRAINT "worker_orchestration_commands_worker_id_tasks_id_fk";
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "worker_run_id" uuid;--> statement-breakpoint
ALTER TABLE "worker_journal_events" ADD CONSTRAINT "worker_journal_events_event_id_conversation_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."conversation_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_journal_events" ADD CONSTRAINT "worker_journal_events_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "worker_journal_pending_idx" ON "worker_journal_events" USING btree ("session_id") WHERE "worker_journal_events"."delivered_at" IS NULL;--> statement-breakpoint
CREATE INDEX "conversation_events_session_time_idx" ON "conversation_events" USING btree ("session_id","created_at","id");
--> statement-breakpoint
CREATE FUNCTION rotate_worker_session_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF EXISTS (SELECT 1 FROM tasks WHERE id = NEW.task_id AND worker_session_id = NEW.id) THEN
		NEW.worker_run_id := gen_random_uuid();
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER rotate_worker_session_run BEFORE UPDATE OF status ON sessions
FOR EACH ROW WHEN (NEW.status IN ('ready_for_launch', 'resuming') AND NEW.status IS DISTINCT FROM OLD.status)
EXECUTE FUNCTION rotate_worker_session_run();
