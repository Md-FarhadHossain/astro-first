-- Migration 0001: Full dashboard-compatible `orders` schema + Meta CAPI tracking columns
-- Target: A fresh Turso database (such as `astro-pro-farhadix`, which currently has 0 tables).
-- Note: If applying to an EXISTING database that already has the `orders` table from the
-- Next.js dashboard, run `migrations/0002_add_capi_columns_existing_db.sql` instead.

CREATE TABLE IF NOT EXISTS orders (
  -- Existing Next.js dashboard columns (100% compatible with Drizzle schema in reference repo)
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  number TEXT NOT NULL,
  address TEXT NOT NULL,
  shipping TEXT,
  shipping_cost REAL,
  total_value REAL,
  status TEXT DEFAULT 'Processing',
  phone_call_status TEXT DEFAULT 'Pending',
  items TEXT,
  district TEXT,
  thana TEXT,
  currency TEXT DEFAULT 'BDT',
  post_id TEXT,
  post_type TEXT,
  client_info TEXT,
  marketing TEXT,
  date TEXT DEFAULT (CURRENT_TIMESTAMP),
  updated_at TEXT,
  shipped_at TEXT,
  delivered_at TEXT,
  returned_at TEXT,
  sms_status TEXT DEFAULT 'Pending',
  note TEXT,
  consignment_id TEXT,
  tracking_code TEXT,
  courier_status TEXT DEFAULT 'pending',
  gender TEXT,
  courier_note TEXT,
  scheduled_date TEXT,

  -- Additive order & Meta Conversions API (CAPI) tracking/retry columns
  email TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  event_id TEXT,
  event_time INTEGER,
  event_source_url TEXT,
  fbp TEXT,
  fbc TEXT,
  client_ip TEXT,
  client_user_agent TEXT,
  capi_status TEXT NOT NULL DEFAULT 'pending',
  capi_attempts INTEGER NOT NULL DEFAULT 0,
  capi_last_response TEXT,
  capi_last_attempt_at TEXT,
  capi_sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);

-- Existing dashboard indexes
CREATE INDEX IF NOT EXISTS idx_orders_number ON orders (number);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_date ON orders (date);
CREATE INDEX IF NOT EXISTS idx_orders_consignment_id ON orders (consignment_id);
CREATE INDEX IF NOT EXISTS idx_orders_courier_status ON orders (courier_status);

-- CAPI retry worker composite index
CREATE INDEX IF NOT EXISTS idx_orders_capi_status_created_at ON orders (capi_status, created_at);
