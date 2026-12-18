import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createClient } from '@libsql/client';
import { PRODUCT_CONFIG, calculateOrderTotals } from '../src/config/product.ts';
import {
  insertPendingOrder,
  normalizeTursoHttpsUrl,
  type NewOrderRow,
} from '../src/lib/db.ts';
import {
  buildPurchaseCapiPayload,
  deliverOrderCapiAndRecord,
  extractMetaCookies,
  sha256Hex,
} from '../src/lib/meta-capi.ts';
import {
  normalizePhoneForCountry,
  validateOrderInput,
} from '../src/lib/validation.ts';
import { runCapiRetrySweep, type RetryWorkerEnv } from '../workers/capi-retry/index.ts';

async function execSqlScript(client: ReturnType<typeof createClient>, sqlText: string) {
  const statements = sqlText
    .split(';')
    .map((s) =>
      s
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim()
    )
    .filter(Boolean);

  for (const stmt of statements) {
    await client.execute(stmt);
  }
}

function makeOrderRow(overrides: Partial<NewOrderRow> = {}): NewOrderRow {
  const orderId = overrides.orderId ?? crypto.randomUUID();
  const eventTime = overrides.eventTime ?? Math.floor(Date.now() / 1000);
  return {
    orderId,
    eventId: orderId,
    eventTime,
    eventSourceUrl: 'https://example.com/?fbclid=IwAR123abc',
    name: 'Farhad Hossain',
    phone: '8801712345678',
    address: 'House 12, Road 5, Dhanmondi, Dhaka',
    email: 'farhad@example.com',
    quantity: 2,
    shippingLabel: 'Inside Dhaka (ঢাকার ভিতরে)',
    shippingCost: 60,
    unitPrice: 490,
    totalValue: 1040,
    currency: 'BDT',
    productId: PRODUCT_CONFIG.id,
    productName: PRODUCT_CONFIG.name,
    productCategory: PRODUCT_CONFIG.category,
    postId: PRODUCT_CONFIG.postId,
    postType: PRODUCT_CONFIG.postType,
    note: null,
    fbp: 'fb.1.1700000000000.987654321',
    fbc: 'fb.1.1700000000000.IwAR123abc',
    clientIp: '103.108.140.10',
    clientUserAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
    capiAttempts: 0,
    marketingJson: '{"utm_source":"facebook"}',
    clientInfoJson: '{"ip":"103.108.140.10"}',
    itemsJson: '[{"item_id":"973","quantity":2}]',
    ...overrides,
  };
}

async function runTests() {
  console.log('1. Testing URL normalization & phone normalization...');
  assert.equal(
    normalizeTursoHttpsUrl('libsql://astro-pro-farhadix.aws-ap-south-1.turso.io'),
    'https://astro-pro-farhadix.aws-ap-south-1.turso.io'
  );
  assert.equal(normalizePhoneForCountry('01712-345 678', '880'), '8801712345678');
  assert.equal(normalizePhoneForCountry('+880 1812345678', '880'), '8801812345678');
  assert.equal(normalizePhoneForCountry('+880 01912345678', '880'), '8801912345678');
  assert.equal(normalizePhoneForCountry('০১৭১২৩৪৫৬৭৮', '880'), '8801712345678'); // Bangla digits
  assert.equal(normalizePhoneForCountry('12345', '880'), null);

  console.log('2. Testing input validation, price isolation, and honeypot...');
  const botCheck = validateOrderInput({
    name: 'Spam Bot',
    phone: '01712345678',
    address: 'Bot street 123',
    website: 'https://spam.invalid',
  });
  assert.equal(botCheck.ok, true);
  if (botCheck.ok) {
    assert.equal(botCheck.data.isBot, true);
  }

  const validInput = validateOrderInput({
    name: '  Rahim   Uddin ',
    phone: '01711223344',
    address: 'Flat 4B, Mirpur 10, Dhaka',
    email: '  RAHIM@Example.com ',
    quantity: '2',
    shipping: 'inside-dhaka',
    price: 1, // malicious spoofed price must be ignored
    currency: 'USD', // malicious spoofed currency must be ignored
    fbclid: 'IwZXh0bgNhZW0CMTAAAR1',
    pageUrl: 'https://shop.example.com/?fbclid=IwZXh0bgNhZW0CMTAAAR1',
  });
  assert.equal(validInput.ok, true);
  if (validInput.ok) {
    assert.equal(validInput.data.isBot, false);
    assert.equal(validInput.data.name, 'Rahim Uddin');
    assert.equal(validInput.data.normalizedPhone, '8801711223344');
    assert.equal(validInput.data.email, 'rahim@example.com');
    assert.equal(validInput.data.quantity, 2);
    const totals = calculateOrderTotals(
      PRODUCT_CONFIG,
      validInput.data.quantity,
      validInput.data.shippingKey
    );
    assert.equal(totals.totalValue, PRODUCT_CONFIG.unitPrice * 2 + 60);
  }

  console.log('3. Testing _fbp / _fbc cookie parsing & fbclid construction...');
  const builtCookies = extractMetaCookies(
    '_fbp=fb.1.1700000000.111222333; other=val',
    'IwAR_TEST_CLICK',
    1712345678901
  );
  assert.equal(builtCookies.fbp, 'fb.1.1700000000.111222333');
  assert.equal(builtCookies.fbc, 'fb.1.1712345678901.IwAR_TEST_CLICK');

  const existingFbc = extractMetaCookies(
    '_fbp=fb.1.1.2; _fbc=fb.1.999.ExistingClick',
    'IwAR_NEW_CLICK',
    1712345678901
  );
  assert.equal(existingFbc.fbc, 'fb.1.999.ExistingClick');

  console.log('4. Testing Web Crypto SHA-256 & Meta CAPI payload format...');
  const sampleRow = makeOrderRow();
  const payload = await buildPurchaseCapiPayload(sampleRow, PRODUCT_CONFIG, 'TEST12345');
  const ev = payload.data[0];
  assert.equal(ev.event_name, 'Purchase');
  assert.equal(ev.event_id, sampleRow.orderId);
  assert.equal(ev.action_source, 'website');
  assert.equal(payload.test_event_code, 'TEST12345');
  assert.deepEqual(ev.user_data.ph, [await sha256Hex('8801712345678')]);
  assert.deepEqual(ev.user_data.em, [await sha256Hex('farhad@example.com')]);
  // Unhashed fields must NOT be hashed
  assert.equal(ev.user_data.client_ip_address, '103.108.140.10');
  assert.equal(ev.user_data.fbp, 'fb.1.1700000000000.987654321');
  assert.equal(ev.user_data.fbc, 'fb.1.1700000000000.IwAR123abc');
  assert.equal(ev.custom_data?.value, 1040);
  assert.equal(ev.custom_data?.currency, 'BDT');

  console.log('5. Testing fresh DB migration (0001) + initial delivery + cron retry lifecycle...');
  const db = createClient({ url: ':memory:' });
  const sql0001 = fs.readFileSync('migrations/0001_create_orders_fresh_db.sql', 'utf8');
  await execSqlScript(db, sql0001);

  const nowSec = 1_800_000_000;

  // 5a. Happy path: order saved as pending -> CAPI succeeds -> marked 'sent'
  const orderSent = makeOrderRow({ eventTime: nowSec });
  await insertPendingOrder(db as any, orderSent);

  const pendingCheck = await db.execute({
    sql: 'SELECT capi_status, capi_attempts FROM orders WHERE order_id = ?',
    args: [orderSent.orderId],
  });
  assert.equal(pendingCheck.rows[0].capi_status, 'pending');
  assert.equal(Number(pendingCheck.rows[0].capi_attempts), 0);

  const okFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ events_received: 1, fbtrace_id: 'TRACE_OK_1' }), {
      status: 200,
    });

  const sentOutcome = await deliverOrderCapiAndRecord(
    db as any,
    orderSent,
    { pixelId: '123456789', accessToken: 'SUPER_SECRET_META_TOKEN_ABC' },
    PRODUCT_CONFIG,
    okFetch
  );
  assert.equal(sentOutcome.status, 'sent');

  const afterSent = await db.execute({
    sql: 'SELECT capi_status, capi_attempts, capi_sent_at FROM orders WHERE order_id = ?',
    args: [orderSent.orderId],
  });
  assert.equal(afterSent.rows[0].capi_status, 'sent');
  assert.equal(Number(afterSent.rows[0].capi_attempts), 1);
  assert.ok(afterSent.rows[0].capi_sent_at);

  // 5b. Failure + secret redaction + cron retry until 10 attempts -> 'failed'
  const orderFail = makeOrderRow({ eventTime: nowSec - 300 }); // 5 minutes old (eligible for cron)
  await insertPendingOrder(db as any, orderFail);

  // Also insert a brand-new pending order (30s old) that cron MUST skip (< 2 min old)
  const orderTooRecent = makeOrderRow({ eventTime: nowSec - 30 });
  await insertPendingOrder(db as any, orderTooRecent);

  // Also insert a stale 7-day-old pending order that cron MUST mark 'expired'
  const orderStale = makeOrderRow({ eventTime: nowSec - 7 * 86400 });
  await insertPendingOrder(db as any, orderStale);

  const secretToken = 'EAAB_SUPER_SECRET_ACCESS_TOKEN_999';
  const failFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        error: {
          message: `Invalid OAuth access token ${secretToken}`,
          code: 190,
          fbtrace_id: 'TRACE_ERR',
        },
      }),
      { status: 400 }
    );

  const workerEnv: RetryWorkerEnv = {
    TURSO_URL: 'https://example.turso.io',
    TURSO_TOKEN: 'unused-in-direct-client-test',
    META_PIXEL_ID: '123456789',
    META_ACCESS_TOKEN: secretToken,
  };

  // Run 9 failing cron sweeps -> orderFail should reach attempts=9 and still be 'pending'
  for (let i = 1; i <= 9; i++) {
    const sweep = await runCapiRetrySweep(db as any, workerEnv, nowSec, failFetch);
    if (i === 1) {
      assert.equal(sweep.expiredCount, 1); // orderStale expired on first sweep
    }
    assert.equal(sweep.selectedCount, 1); // only orderFail (orderTooRecent skipped!)
    assert.equal(sweep.pendingCount, 1);
  }

  // 10th failing sweep -> orderFail moves to 'failed'
  const tenthSweep = await runCapiRetrySweep(db as any, workerEnv, nowSec, failFetch);
  assert.equal(tenthSweep.failedCount, 1);

  const failRow = await db.execute({
    sql: 'SELECT capi_status, capi_attempts, capi_last_response FROM orders WHERE order_id = ?',
    args: [orderFail.orderId],
  });
  assert.equal(failRow.rows[0].capi_status, 'failed');
  assert.equal(Number(failRow.rows[0].capi_attempts), 10);
  // Verify secret token was scrubbed from DB error log!
  assert.equal(String(failRow.rows[0].capi_last_response).includes(secretToken), false);

  const expiredRow = await db.execute({
    sql: 'SELECT capi_status FROM orders WHERE order_id = ?',
    args: [orderStale.orderId],
  });
  assert.equal(expiredRow.rows[0].capi_status, 'expired');

  console.log('6. Testing additive migration (0002) on pre-existing Next.js dashboard schema...');
  const legacyDb = createClient({ url: ':memory:' });
  await legacyDb.execute(`
    CREATE TABLE orders (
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
      scheduled_date TEXT
    )
  `);
  // Insert a historical order from the old website
  await legacyDb.execute({
    sql: `INSERT INTO orders (order_id, name, number, address, total_value) VALUES ('ORD-43210', 'Old Customer', '01700000000', 'Dhaka', 550)`,
    args: [],
  });

  const sql0002 = fs.readFileSync('migrations/0002_add_capi_columns_existing_db.sql', 'utf8');
  await execSqlScript(legacyDb, sql0002);

  // Verify old order wasn't lost AND cron does NOT re-fire it
  const legacySweep = await runCapiRetrySweep(legacyDb as any, workerEnv, nowSec, okFetch);
  assert.equal(legacySweep.selectedCount, 0);

  // Verify new Astro order inserts cleanly into migrated legacy table
  const postMigrationOrder = makeOrderRow({ eventTime: nowSec - 300 });
  await insertPendingOrder(legacyDb as any, postMigrationOrder);
  const recoverySweep = await runCapiRetrySweep(legacyDb as any, workerEnv, nowSec, okFetch);
  assert.equal(recoverySweep.selectedCount, 1);
  assert.equal(recoverySweep.sentCount, 1);

  console.log('\n✅ ALL 6 TEST SUITES PASSED!');
}

runTests().catch((err) => {
  console.error('Test failure:', err);
  process.exit(1);
});
