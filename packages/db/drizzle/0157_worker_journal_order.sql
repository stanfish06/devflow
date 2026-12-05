DROP INDEX "worker_journal_pending_idx";--> statement-breakpoint
ALTER TABLE "worker_journal_events" ALTER COLUMN "payload" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "worker_recovery_run_id" uuid;--> statement-breakpoint
CREATE INDEX "worker_journal_session_delivery_idx" ON "worker_journal_events" USING btree ("session_id","delivered_at");
--> statement-breakpoint
CREATE FUNCTION order_worker_conversation_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF EXISTS (SELECT 1 FROM tasks WHERE id = NEW.task_id AND worker_session_id = NEW.session_id) THEN
		-- Serialize every writer, including user prompts and queue drains, on the same session.
		PERFORM 1 FROM sessions WHERE id = NEW.session_id FOR NO KEY UPDATE;
		SELECT greatest(NEW.created_at, max(created_at) + 1) INTO NEW.created_at
		FROM conversation_events WHERE session_id = NEW.session_id;
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER order_worker_event BEFORE INSERT ON conversation_events
FOR EACH ROW WHEN (NEW.task_id IS NOT NULL) EXECUTE FUNCTION order_worker_conversation_event();
--> statement-breakpoint
CREATE FUNCTION enqueue_worker_conversation_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	-- The daemon already saved its provider payload in this transaction. Other writers reference the event row.
	INSERT INTO worker_journal_events(event_id, session_id)
	SELECT e.id, e.session_id FROM conversation_events e
	JOIN tasks t ON t.id = e.task_id AND t.worker_session_id = e.session_id
	WHERE e.id = NEW.id
	ON CONFLICT (event_id) DO NOTHING;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER enqueue_worker_event AFTER INSERT ON conversation_events
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.task_id IS NOT NULL)
EXECUTE FUNCTION enqueue_worker_conversation_event();

--> statement-breakpoint
-- UUID approvals were normalized to lowercase before named hosts were supported.
UPDATE approvals a SET host_id = s.host_id FROM sessions s
WHERE a.session_id = s.id AND a.organization_id = s.organization_id
AND a.host_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
AND a.host_id = lower(s.host_id) AND a.host_id <> s.host_id;
