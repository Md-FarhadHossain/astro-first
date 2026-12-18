import { createClient, type Client, type Row } from '@libsql/client/web';

export interface DbCredentials {
  url: string;
  authToken: string;
}

export interface OrderCapiRecord {
  orderId: string;
  eventId: string;
  eventTime: number;
  eventSourceUrl: string | null;
  name: string;
  phone: string;
  email: string | null;
  quantity: number;
  totalValue: number;
  currency: string;
  fbp: string | null;
  fbc: string | null;
  clientIp: string | null;
  clientUserAgent: string | null;
  capiAttempts: number;
}

export interface NewOrderRow extends OrderCapiRecord {
  address: string;
  shippingLabel: string;
  shippingCost: number;
  unitPrice: number;
  productId: string;
  productName: string;
  productCategory: string;
  postId: string;
  postType: string;
  note: string | null;
  marketingJson: string;
  clientInfoJson: string;
  itemsJson: string;
}

/**
 * Ensures Turso URL uses `https://` for Cloudflare Workers compatibility (`@libsql/client/web`).
 */
export function normalizeTursoHttpsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('TURSO_URL is empty or not configured.');
  }
  if (trimmed.startsWith('libsql://')) {
    return `https://${trimmed.slice('libsql://'.length)}`;
  }
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return trimmed;
  }
  throw new Error('TURSO_URL must start with https:// or libsql://');
}

export function createTursoClient(creds: DbCredentials): Client {
  const url = normalizeTursoHttpsUrl(creds.url);
  const authToken = creds.authToken.trim();
  if (!authToken) {
    throw new Error('TURSO_TOKEN is empty or not configured.');
  }
  return createClient({ url, authToken });
}

/**
 * Inserts an order with `capi_status = 'pending'` BEFORE any Meta CAPI request is attempted.
 * Populates both the existing Next.js dashboard columns and the new CAPI tracking columns.
 * Uses strictly parameterized SQL.
 */
export async function insertPendingOrder(client: Client, row: NewOrderRow): Promise<void> {
  const nowIsoSql = new Date(row.eventTime * 1000).toISOString().replace('T', ' ').slice(0, 19);

  await client.execute({
    sql: `
      INSERT INTO orders (
        order_id,
        name,
        number,
        address,
        shipping,
        shipping_cost,
        total_value,
        status,
        phone_call_status,
        items,
        currency,
        post_id,
        post_type,
        client_info,
        marketing,
        date,
        sms_status,
        note,
        courier_status,
        email,
        quantity,
        event_id,
        event_time,
        event_source_url,
        fbp,
        fbc,
        client_ip,
        client_user_agent,
        capi_status,
        capi_attempts,
        created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, 'Processing', 'Pending', ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, 'pending',
        ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?
      )
    `,
    args: [
      row.orderId,
      row.name,
      row.phone,
      row.address,
      row.shippingLabel,
      row.shippingCost,
      row.totalValue,
      row.itemsJson,
      row.currency,
      row.postId,
      row.postType,
      row.clientInfoJson,
      row.marketingJson,
      nowIsoSql,
      row.note,
      row.email,
      row.quantity,
      row.eventId,
      row.eventTime,
      row.eventSourceUrl,
      row.fbp,
      row.fbc,
      row.clientIp,
      row.clientUserAgent,
      nowIsoSql,
    ],
  });
}

export async function recordCapiSuccess(
  client: Client,
  orderId: string,
  attemptNumber: number,
  responseSummary: string
): Promise<void> {
  await client.execute({
    sql: `
      UPDATE orders
      SET
        capi_status = 'sent',
        capi_attempts = ?,
        capi_last_response = ?,
        capi_last_attempt_at = CURRENT_TIMESTAMP,
        capi_sent_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
      WHERE order_id = ?
    `,
    args: [attemptNumber, responseSummary.slice(0, 1000), orderId],
  });
}

export async function recordCapiFailure(
  client: Client,
  orderId: string,
  attemptNumber: number,
  maxAttempts: number,
  errorSummary: string
): Promise<'pending' | 'failed'> {
  const nextStatus: 'pending' | 'failed' = attemptNumber >= maxAttempts ? 'failed' : 'pending';

  await client.execute({
    sql: `
      UPDATE orders
      SET
        capi_status = ?,
        capi_attempts = ?,
        capi_last_response = ?,
        capi_last_attempt_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
      WHERE order_id = ? AND capi_status != 'sent'
    `,
    args: [nextStatus, attemptNumber, errorSummary.slice(0, 1000), orderId],
  });

  return nextStatus;
}

/**
 * Marks pending orders older than `expireAgeSeconds` (default ~6 days) as `'expired'`,
 * because Meta Conversions API rejects any payload whose `event_time` is older than 7 days.
 */
export async function expireStalePendingOrders(
  client: Client,
  nowUnixSec: number,
  expireAgeSeconds: number
): Promise<number> {
  const cutoffUnix = nowUnixSec - expireAgeSeconds;
  const cutoffSqlTimestamp = new Date(cutoffUnix * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);

  const res = await client.execute({
    sql: `
      UPDATE orders
      SET
        capi_status = 'expired',
        capi_last_response = 'Expired: pending for more than 6 days (Meta 7-day event_time limit)',
        updated_at = CURRENT_TIMESTAMP
      WHERE capi_status = 'pending'
        AND event_id IS NOT NULL
        AND (
          (event_time IS NOT NULL AND event_time < ?)
          OR (event_time IS NULL AND COALESCE(created_at, date) < ?)
        )
    `,
    args: [cutoffUnix, cutoffSqlTimestamp],
  });

  return Number(res.rowsAffected ?? 0);
}

function asNullableString(val: unknown): string | null {
  return typeof val === 'string' && val.length > 0 ? val : null;
}

function mapRowToCapiRecord(row: Row, fallbackUnixSec: number): OrderCapiRecord {
  const orderId = String(row.order_id ?? '');
  const eventId = asNullableString(row.event_id) ?? orderId;
  const rawEventTime = Number(row.event_time);
  const eventTime =
    Number.isFinite(rawEventTime) && rawEventTime > 0 ? Math.floor(rawEventTime) : fallbackUnixSec;
  const rawQty = Number(row.quantity);
  const quantity = Number.isInteger(rawQty) && rawQty > 0 ? rawQty : 1;
  const rawVal = Number(row.total_value);
  const totalValue = Number.isFinite(rawVal) && rawVal >= 0 ? rawVal : 0;
  const rawAttempts = Number(row.capi_attempts);
  const capiAttempts = Number.isInteger(rawAttempts) && rawAttempts >= 0 ? rawAttempts : 0;

  return {
    orderId,
    eventId,
    eventTime,
    eventSourceUrl: asNullableString(row.event_source_url),
    name: String(row.name ?? ''),
    phone: String(row.number ?? ''),
    email: asNullableString(row.email),
    quantity,
    totalValue,
    currency: asNullableString(row.currency) ?? 'BDT',
    fbp: asNullableString(row.fbp),
    fbc: asNullableString(row.fbc),
    clientIp: asNullableString(row.client_ip),
    clientUserAgent: asNullableString(row.client_user_agent),
    capiAttempts,
  };
}

/**
 * Selects a small batch of `pending` orders eligible for retry:
 * - `capi_status = 'pending'` and `event_id IS NOT NULL`
 * - `capi_attempts < maxAttempts` (default 10)
 * - older than `minAgeSeconds` (default 120s, avoiding race with initial `waitUntil`)
 * - newer than `expireAgeSeconds` (default 6 days)
 */
export async function fetchRetryablePendingOrders(
  client: Client,
  options: {
    nowUnixSec: number;
    minAgeSeconds: number;
    expireAgeSeconds: number;
    maxAttempts: number;
    batchSize: number;
  }
): Promise<OrderCapiRecord[]> {
  const maxEventTime = options.nowUnixSec - options.minAgeSeconds;
  const minEventTime = options.nowUnixSec - options.expireAgeSeconds;
  const maxCreatedAtSql = new Date(maxEventTime * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);
  const minCreatedAtSql = new Date(minEventTime * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);

  const res = await client.execute({
    sql: `
      SELECT
        order_id,
        event_id,
        event_time,
        event_source_url,
        name,
        number,
        email,
        quantity,
        total_value,
        currency,
        fbp,
        fbc,
        client_ip,
        client_user_agent,
        capi_attempts
      FROM orders
      WHERE capi_status = 'pending'
        AND event_id IS NOT NULL
        AND capi_attempts < ?
        AND COALESCE(created_at, date) <= ?
        AND COALESCE(created_at, date) >= ?
        AND (event_time IS NULL OR (event_time <= ? AND event_time >= ?))
      ORDER BY COALESCE(created_at, date) ASC
      LIMIT ?
    `,
    args: [
      options.maxAttempts,
      maxCreatedAtSql,
      minCreatedAtSql,
      maxEventTime,
      minEventTime,
      options.batchSize,
    ],
  });

  return res.rows.map((r) => mapRowToCapiRecord(r, maxEventTime));
}
