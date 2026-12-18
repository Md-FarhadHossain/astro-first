-- Migration 0002: Purely ADDITIVE migration for an existing populated `orders` table
-- Target: An existing Turso database already running the Next.js dashboard (`orders` exists).
-- Safety:
--   * Never drops, renames, or rewrites any existing table, column, or row data.
--   * Uses constant defaults required by SQLite `ALTER TABLE ... ADD COLUMN`.
--   * Marks pre-existing rows (where `event_id IS NULL`) as `capi_status = 'sent'` so the
--     cron retry worker never re-sends historical conversions from the old website.

ALTER TABLE orders ADD COLUMN email TEXT;
ALTER TABLE orders ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1;
ALTER TABLE orders ADD COLUMN event_id TEXT;
ALTER TABLE orders ADD COLUMN event_time INTEGER;
ALTER TABLE orders ADD COLUMN event_source_url TEXT;
ALTER TABLE orders ADD COLUMN fbp TEXT;
ALTER TABLE orders ADD COLUMN fbc TEXT;
ALTER TABLE orders ADD COLUMN client_ip TEXT;
ALTER TABLE orders ADD COLUMN client_user_agent TEXT;
ALTER TABLE orders ADD COLUMN capi_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE orders ADD COLUMN capi_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN capi_last_response TEXT;
ALTER TABLE orders ADD COLUMN capi_last_attempt_at TEXT;
ALTER TABLE orders ADD COLUMN capi_sent_at TEXT;
ALTER TABLE orders ADD COLUMN created_at TEXT;

-- Backfill `created_at` from existing `date` column and protect historical rows from retry
UPDATE orders
SET
  created_at = COALESCE(date, CURRENT_TIMESTAMP),
  capi_status = 'sent'
WHERE event_id IS NULL;

-- Composite index used by the 5-minute Cron Retry Worker
CREATE INDEX IF NOT EXISTS idx_orders_capi_status_created_at
  ON orders (capi_status, created_at);
