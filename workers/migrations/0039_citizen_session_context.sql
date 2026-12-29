-- Approximate per-session network-location hints captured from Cloudflare.
-- Citizen chats otherwise remain stateless UUIDs in messages.session_id; this
-- side table avoids adding non-message rows and preserves the >=4-message
-- engagement metric. Explicit caller-provided location remains authoritative.
CREATE TABLE IF NOT EXISTS citizen_session_context (
  session_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  location_hint TEXT,
  location_source TEXT NOT NULL DEFAULT 'cloudflare',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_citizen_session_context_tenant_updated
  ON citizen_session_context(tenant_id, updated_at);
