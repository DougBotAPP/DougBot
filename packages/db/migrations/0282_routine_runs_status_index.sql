-- Routine runs by state, in a workspace or across them: the sweeps' `status = 'queued'`, a run's open and failed ones.
-- Without it each of those reads scanned the whole table (production: 64 thousand scans, 248 million rows read).
CREATE INDEX IF NOT EXISTS "routine_runs_status_org_id_index" ON "routine_runs" USING btree ("status","org_id");
