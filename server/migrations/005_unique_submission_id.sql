-- Enforce idempotency per non-null submission_id atomically in SQLite.
-- Using a partial index allows multiple rows with NULL submission_id.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
ON leads(submission_id)
WHERE submission_id IS NOT NULL;

