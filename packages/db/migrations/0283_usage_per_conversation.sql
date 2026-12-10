-- A conversation's or a task's usage (ADR 0063 addendum, 2026-12-10): the model calls of its runs, and the runs of a
-- channel. Both tables only grow, so both indexes are built concurrently.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "usage_records_run_id_index" ON "usage_records" USING btree ("run_id") WHERE "run_id" is not null;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "agent_runs_org_channel_idx" ON "agent_runs" USING btree ("org_id","channel_id");
