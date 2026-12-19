-- 0038: Quality-loop columns.
--
-- 1. feedback.transcript_snapshot — the session's chat transcript, captured
--    INTO the feedback row at negative-rating time. Motivation (prod,
--    2026-12): every thumbs-down older than the 90-day message-retention
--    window became unreviewable — the messages rows were purged, leaving only
--    a 100-char message_preview, so "the bot answered badly" could never be
--    root-caused after the fact. The snapshot travels with the feedback row.
--
-- 2. session_analysis.abandoned_urgent — flags sessions that looked
--    urgent/critical but ended mid-triage (the bot's final message asked a
--    question the citizen never answered, and no contact info was left).
--    This is the one-message drop-off pattern quantified in the daily report
--    so prompt improvements (urgent-case "one complete message" rule) can be
--    measured.

ALTER TABLE feedback ADD COLUMN transcript_snapshot TEXT;
ALTER TABLE session_analysis ADD COLUMN abandoned_urgent INTEGER DEFAULT 0;

-- Reporting index: the daily report's negative-feedback section scans
-- rating=0 rows for the period.
CREATE INDEX IF NOT EXISTS idx_feedback_negative_recent
  ON feedback(tenant_id, rating, created_at);
