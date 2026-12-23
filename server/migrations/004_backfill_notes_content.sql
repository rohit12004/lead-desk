-- Backfill notes.content for rows created before 003_notes_content.sql
-- (which mistakenly filtered WHERE content IS NOT NULL instead of IS NULL).
UPDATE notes SET content = body WHERE content IS NULL;

