# Single-Product Order Landing Page (Astro + Cloudflare Workers + Turso + Meta CAPI)

Production-ready, mobile-first single-product order funnel built to run at **$0/month on Cloudflare's Free Tier** with guaranteed order persistence in Turso and deduplicated browser + server Meta (`Purchase`) conversion tracking.

---

## Architecture Overview

1. **Prerendered Static Landing Page (`src/pages/index.astro`)**
   - Built at compile time (`output: 'static'`) and served directly from Cloudflare Workers Static Assets (0 Worker invocations on page views).
   - Captures `fbclid` from ad URLs into a 90-day first-party `_fbc` cookie (`fb.1.<timestamp_ms>.<fbclid>`), fires Meta Pixel `PageView` on load, `InitiateCheckout` on first form interaction, and `Purchase` (`{ eventID: orderId }`) after the server confirms the order was saved.
2. **Single Server Order Route (`src/pages/api/orders.ts`, `export const prerender = false`)**
   - Validates and trims input (`name`, `phone`, `address`, optional `email`, `quantity`, `shipping`), short-circuits bots via a hidden honeypot field, and computes price/currency strictly from `src/config/product.ts`.
   - Generates one UUID (`crypto.randomUUID()`) used as **both** `order_id` and Meta `event_id`.
   - **Saves the order to Turso first** (`@libsql/client/web` over `https://`) with `capi_status = 'pending'`. Remains 100% compatible with the existing Next.js admin dashboard schema (`orders` table).
   - Dispatches the Meta Conversions API `Purchase` event inside `Astro.locals.cfContext.waitUntil(...)` using `fetch` + Web Crypto `SHA-256` + `Authorization: Bearer <META_ACCESS_TOKEN>`, updating `capi_status` to `'sent'` (or recording the error and incrementing `capi_attempts`).
3. **5-Minute Cron Retry Worker (`workers/capi-retry/index.ts`)**
   - Standalone Cloudflare Worker (`crons = ["*/5 * * * *"]`) importing the **exact same shared delivery module** (`src/lib/meta-capi.ts`).
   - Marks pending events older than 6 days as `'expired'` (Meta rejects `event_time` > 7 days old).
   - Selects up to 15 `pending` orders per run (`capi_attempts < 10`, older than 2 minutes) — staying under 32 external subrequests per invocation (well below Cloudflare Free Tier's 50-subrequest limit).
   - Retries using the original stored `event_id` and `event_time`. Marks `'failed'` after 10 unsuccessful attempts.

---

## Customize Product & Copy

- Edit product name, price, currency, country code (`880`), and delivery zones in [`src/config/product.ts`](./src/config/product.ts).
- Edit landing page headlines and bullets in [`src/pages/index.astro`](./src/pages/index.astro).

---

## 1. Run the Database Migration (Turso)

Inspect which database you are targeting before running a migration:

- **Option A — Fresh Turso database (0 tables, such as `astro-pro-farhadix`):**
  Creates the full Next.js-dashboard-compatible `orders` table plus the CAPI tracking columns and indexes.
  ```bash
  turso db shell <your-db-name> < migrations/0001_create_orders_fresh_db.sql
  ```

- **Option B — Existing populated Turso database (already has `orders` from the Next.js site/dashboard):**
  Purely additive `ALTER TABLE orders ADD COLUMN ...` migration. Never drops or rewrites existing data, and marks historical rows (`event_id IS NULL`) as `capi_status = 'sent'` so old orders are never re-fired to Meta.
  ```bash
  turso db shell <your-db-name> < migrations/0002_add_capi_columns_existing_db.sql
  ```

Verify the columns and index exist:
```bash
turso db shell <your-db-name> "PRAGMA table_info(orders);"
turso db shell <your-db-name> "PRAGMA index_list(orders);"
```

---

## 2. Local Development

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create `.dev.vars` for the Astro site (gitignored):
   ```bash
   cp .dev.vars.example .dev.vars
   ```
   Fill in `TURSO_URL` (use `https://...`, e.g. `https://astro-pro-farhadix.aws-ap-south-1.turso.io`), `TURSO_TOKEN`, `PUBLIC_META_PIXEL_ID`, `META_PIXEL_ID`, `META_ACCESS_TOKEN`, and optionally `TEST_EVENT_CODE`.

3. Start the Astro dev server (runs inside Cloudflare `workerd`):
   ```bash
   npm run dev
   ```
   Open `http://localhost:4321`.

4. To test the Cron Retry Worker locally in a second terminal:
   ```bash
   cp workers/capi-retry/.dev.vars.example workers/capi-retry/.dev.vars
   # Fill in TURSO_URL, TURSO_TOKEN, META_PIXEL_ID, META_ACCESS_TOKEN in workers/capi-retry/.dev.vars
   npm run dev:cron
   ```
   Trigger a scheduled cron run manually:
   ```bash
   curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"
   ```

5. Run automated type checks and verification tests:
   ```bash
   npm run check
   npm test
   ```

---

## 3. Set Production Secrets (Site Worker & Cron Worker Separately)

Authenticate both Cloudflare CLIs once (`cf` for the Astro 7 Worker, `wrangler` for the Cron Retry Worker):
```bash
npx cf auth login
npx wrangler login
```

### A. Site Worker (`astro-order-landing`)
Set each secret via Wrangler (prompts interactively so secrets stay out of shell history):
```bash
npx wrangler secret put TURSO_URL --name astro-order-landing
npx wrangler secret put TURSO_TOKEN --name astro-order-landing
npx wrangler secret put META_PIXEL_ID --name astro-order-landing
npx wrangler secret put META_ACCESS_TOKEN --name astro-order-landing

# Optional while verifying in Meta Test Events (delete afterwards with `npx wrangler secret delete TEST_EVENT_CODE --name astro-order-landing`):
npx wrangler secret put TEST_EVENT_CODE --name astro-order-landing
```
> **Note:** Use the `https://` form for `TURSO_URL` (for example `https://astro-pro-farhadix.aws-ap-south-1.turso.io`). Our DB helper also auto-converts `libsql://` to `https://` defensively.

### B. Cron Retry Worker (`astro-order-capi-retry`)
```bash
npx wrangler secret put TURSO_URL --config workers/capi-retry/wrangler.jsonc
npx wrangler secret put TURSO_TOKEN --config workers/capi-retry/wrangler.jsonc
npx wrangler secret put META_PIXEL_ID --config workers/capi-retry/wrangler.jsonc
npx wrangler secret put META_ACCESS_TOKEN --config workers/capi-retry/wrangler.jsonc

# Optional while testing retries with Meta Test Events:
npx wrangler secret put TEST_EVENT_CODE --config workers/capi-retry/wrangler.jsonc
```

---

## 4. Build & Deploy Both Workers

### Deploy 1: Astro Static Site + Order Endpoint (`astro-order-landing`)
Pass `PUBLIC_META_PIXEL_ID` at build time so the prerendered static HTML embeds your Meta Pixel ID:

**Linux / macOS (bash/zsh):**
```bash
PUBLIC_META_PIXEL_ID=YOUR_PIXEL_ID npm run deploy:site
```

**Windows (PowerShell):**
```powershell
$env:PUBLIC_META_PIXEL_ID="YOUR_PIXEL_ID"; npm run deploy:site
```

*(Note: If deploying for the very first time before secrets exist on `astro-order-landing`, either create the Worker/secrets first or deploy once, run the `wrangler secret put --name astro-order-landing` commands in Section 3A, and test.)*

### Deploy 2: 5-Minute Cron Retry Worker (`astro-order-capi-retry`)
```bash
npm run deploy:cron
```

---

## 5. Connect Your Custom Domain

Connecting your root domain or subdomain directly to the Worker ensures `_fbp` and `_fbc` cookies are first-party and `CF-Connecting-IP` reflects real visitor IPs:

1. Add your domain to Cloudflare DNS (Free plan).
2. In the Cloudflare Dashboard, open **Compute (Workers) → Workers & Pages → `astro-order-landing`**.
3. Go to **Settings → Domains & Routes → + Add → Custom Domain**.
4. Enter your domain (e.g. `order.yourdomain.com` or `yourdomain.com`) and click **Add Custom Domain**. Cloudflare automatically issues the TLS certificate and routes traffic to your static assets + `/api/orders`.
5. *(Keep `astro-order-capi-retry` without a public domain — it runs strictly on its 5-minute Cron Trigger with `workers_dev: false`.)*

---

## 6. Production Testing Checklist

### a. Verify Browser + Server Deduplication (`TEST_EVENT_CODE`)
1. Open **Meta Events Manager → Data Sources → Your Pixel → Test Events** and copy your Test Event Code (e.g. `TEST12345`).
2. Set `TEST_EVENT_CODE` on `astro-order-landing` (or in `.dev.vars` locally).
3. Visit your landing page URL with a test click ID: `https://yourdomain.com/?fbclid=IwAR_test_dedup_001`.
4. Submit an order through the form (including phone + email).
5. In Meta **Test Events**, confirm:
   - `PageView` appears (Browser).
   - **Purchase** appears as **1 deduplicated conversion** (showing both **Browser** and **Server** received the same `event_id`, with one marked *Processed* and the duplicate marked *Deduplicated*).

### b. Confirm Database Row Status (`capi_status = 'sent'`)
Run in Turso shell:
```bash
turso db shell <your-db-name> "SELECT order_id, event_id, total_value, capi_status, capi_attempts, capi_sent_at, capi_last_response FROM orders ORDER BY id DESC LIMIT 5;"
```
Confirm `order_id` equals `event_id`, `capi_status` is `'sent'`, `capi_attempts` is `1`, and `capi_sent_at` is populated.

### c. Simulate a Meta Failure & Verify Automatic Cron Retry -> `failed`
1. Temporarily set an invalid `META_ACCESS_TOKEN` (e.g. `invalid_token_test`) on both Workers (or in `.dev.vars` + `workers/capi-retry/.dev.vars` locally).
2. Submit a test order on the landing page.
   - Confirm the user still sees **Order Confirmed!** immediately (orders are never lost when Meta is down).
   - Query Turso: confirm the row exists with `capi_status = 'pending'`, `capi_attempts = 1`, and `capi_last_response` showing `HTTP 400: code=190 ...` (with no raw token leaked).
3. Wait > 2 minutes so the order is eligible for cron pickup, then let the 5-minute cron fire (or trigger `curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"` locally 9 times).
   - Confirm `capi_attempts` increments on each run (`2` -> `3` -> ... -> `10`) and `capi_status` transitions from `'pending'` to `'failed'` on attempt `10`.
   - *(Alternatively, restore the valid `META_ACCESS_TOKEN` before attempt 10 and confirm the very next cron sweep delivers the event and transitions `capi_status` from `'pending'` to `'sent'`!)*
4. Restore your real `META_ACCESS_TOKEN` and remove `TEST_EVENT_CODE` once testing is complete:
   ```bash
   npx wrangler secret put META_ACCESS_TOKEN --name astro-order-landing
   npx wrangler secret put META_ACCESS_TOKEN --config workers/capi-retry/wrangler.jsonc
   npx wrangler secret delete TEST_EVENT_CODE --name astro-order-landing
   npx wrangler secret delete TEST_EVENT_CODE --config workers/capi-retry/wrangler.jsonc
   ```

### d. Confirm Event Match Quality (EMQ) Parameters in Events Manager
In Meta Events Manager → **Test Events** (click on the server `Purchase` event to expand **Customer Information Parameters**), verify all match keys arrived:
- `Client IP Address` (unhashed)
- `Client User Agent` (unhashed)
- `Click ID (fbc)` (unhashed `fb.1.<ms>.<fbclid>`)
- `Browser ID (fbp)` (unhashed `_fbp` cookie)
- `Phone` (SHA-256 hashed with `880` country code)
- `Email` (SHA-256 hashed, when filled)
- `First Name`, `Last Name`, `Country`, `External ID` (SHA-256 hashed)

---

## Adding Cloudflare Turnstile Later (Abuse Protection)

A hidden honeypot field (`name="website"`) is active now. If you ever experience sophisticated bot spam:
1. Create a free Turnstile widget in Cloudflare Dashboard → **Turnstile**.
2. Paste `<div class="cf-turnstile" data-sitekey="YOUR_SITE_KEY"></div>` + `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` at the marked Turnstile comment in `src/pages/index.astro`.
3. Add `TURNSTILE_SECRET_KEY` via `wrangler secret put` and enable the verification block documented in `src/pages/api/orders.ts`.
