import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import {
  calculateOrderTotals,
  resolveProductConfig,
} from '../../config/product.ts';
import {
  createTursoClient,
  insertPendingOrder,
  type NewOrderRow,
} from '../../lib/db.ts';
import {
  buildPurchaseCapiPayload,
  deliverOrderCapiAndRecord,
  extractMetaCookies,
  sendCapiRequest,
  type MetaCapiConfig,
} from '../../lib/meta-capi.ts';
import { validateOrderInput } from '../../lib/validation.ts';

// Explicitly opt this single route into on-demand Cloudflare Worker execution.
export const prerender = false;

const MAX_BODY_BYTES = 32 * 1024; // 32 KB max request body

const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

async function parseRequestBody(
  request: Request
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: 'Request payload is too large.' };
  }

  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();

  try {
    if (contentType.includes('application/json')) {
      const rawText = await request.text();
      if (rawText.length > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: 'Request payload is too large.' };
      }
      const parsed: unknown = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, status: 400, error: 'Expected a JSON object body.' };
      }
      return { ok: true, payload: parsed as Record<string, unknown> };
    }

    if (
      contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('multipart/form-data')
    ) {
      const form = await request.formData();
      const obj: Record<string, unknown> = {};
      for (const [key, value] of form.entries()) {
        if (typeof value === 'string') {
          obj[key] = value;
        }
      }
      return { ok: true, payload: obj };
    }

    return {
      ok: false,
      status: 415,
      error: 'Unsupported Content-Type. Send application/json.',
    };
  } catch {
    return { ok: false, status: 400, error: 'Malformed request body.' };
  }
}

export const POST: APIRoute = async ({ request, locals }) => {
  const parsedBody = await parseRequestBody(request);
  if (!parsedBody.ok) {
    return jsonResponse({ ok: false, error: parsedBody.error }, parsedBody.status);
  }

  const runtimeEnv = env as unknown as Record<string, unknown>;

  const productConfig = resolveProductConfig({
    PRODUCT_NAME: typeof runtimeEnv.PRODUCT_NAME === 'string' ? runtimeEnv.PRODUCT_NAME : undefined,
    PRODUCT_PRICE: typeof runtimeEnv.PRODUCT_PRICE === 'string' ? runtimeEnv.PRODUCT_PRICE : undefined,
    PRODUCT_CURRENCY:
      typeof runtimeEnv.PRODUCT_CURRENCY === 'string' ? runtimeEnv.PRODUCT_CURRENCY : undefined,
    PHONE_COUNTRY_CODE:
      typeof runtimeEnv.PHONE_COUNTRY_CODE === 'string' ? runtimeEnv.PHONE_COUNTRY_CODE : undefined,
  });

  // 1. Validate & sanitize input (includes hidden honeypot check)
  const validation = validateOrderInput(parsedBody.payload, productConfig);
  if (!validation.ok) {
    return jsonResponse(
      {
        ok: false,
        error: validation.error,
        ...(validation.field ? { field: validation.field } : {}),
      },
      400
    );
  }

  const input = validation.data;

  // 2. Price and currency come exclusively from server config, never from the browser
  const totals = calculateOrderTotals(productConfig, input.quantity, input.shippingKey);

  // Honeypot triggered: pretend success to automated bots without touching DB or Meta CAPI
  if (input.isBot) {
    return jsonResponse({
      ok: true,
      orderId: crypto.randomUUID(),
      value: totals.totalValue,
      currency: productConfig.currency,
    });
  }

  /*
   * NOTE — Where to add Cloudflare Turnstile verification when needed:
   * 1. Add a Turnstile widget (`<div class="cf-turnstile" data-sitekey="..."></div>`) inside
   *    the order form in `src/pages/index.astro` and store `TURNSTILE_SECRET_KEY` via Wrangler secret.
   * 2. Right here (before generating the order or querying Turso), read
   *    `parsedBody.payload['cf-turnstile-response']` and POST `{ secret, response, remoteip }`
   *    to `https://challenges.cloudflare.com/turnstile/v0/siteverify`.
   * 3. Reject with HTTP 403 if `!verifyJson.success`.
   */

  // 3. Generate a single UUID: acts as BOTH `order_id` AND Meta `event_id`
  const orderId = crypto.randomUUID();
  const nowMs = Date.now();
  const eventTime = Math.floor(nowMs / 1000);

  // 4. Collect request tracking signals: CF-Connecting-IP, User-Agent, _fbp/_fbc cookies, page URL
  const clientIp =
    request.headers.get('CF-Connecting-IP')?.trim() ||
    request.headers.get('cf-connecting-ip')?.trim() ||
    null;
  const clientUserAgent = request.headers.get('User-Agent')?.trim().slice(0, 512) || null;

  const { fbp, fbc } = extractMetaCookies(
    request.headers.get('Cookie'),
    input.fbclid,
    nowMs
  );

  let eventSourceUrl = input.pageUrl;
  if (!eventSourceUrl) {
    const referer = request.headers.get('Referer')?.trim();
    if (referer && (referer.startsWith('https://') || referer.startsWith('http://'))) {
      eventSourceUrl = referer.slice(0, 1000);
    } else {
      eventSourceUrl = new URL('/', request.url).toString();
    }
  }

  // 5. Try to save the order to Turso if configured & table exists.
  //    In testing mode (no DB configured or migration not yet run), continue without failing
  //    so the thank-you redirect and Meta CAPI Purchase event can still be tested end-to-end.
  const tursoUrl = typeof runtimeEnv.TURSO_URL === 'string' ? runtimeEnv.TURSO_URL.trim() : '';
  const tursoToken =
    typeof runtimeEnv.TURSO_TOKEN === 'string' ? runtimeEnv.TURSO_TOKEN.trim() : '';

  const itemsJson = JSON.stringify([
    {
      item_id: productConfig.id,
      item_name: productConfig.name,
      price: productConfig.unitPrice,
      item_category: productConfig.category,
      quantity: input.quantity,
    },
  ]);

  const clientInfoJson = JSON.stringify({
    ip: clientIp,
    userAgent: clientUserAgent,
    fbp,
    fbc,
    pageUrl: eventSourceUrl,
  });

  const marketingJson = JSON.stringify({
    ...input.utm,
    landing_page: eventSourceUrl,
    ...(input.fbclid ? { fbclid: input.fbclid } : {}),
  });

  const newOrderRow: NewOrderRow = {
    orderId,
    eventId: orderId,
    eventTime,
    eventSourceUrl,
    name: input.name,
    phone: input.normalizedPhone,
    address: input.address,
    email: input.email,
    quantity: input.quantity,
    shippingLabel: totals.shippingOption.label,
    shippingCost: totals.shippingCost,
    unitPrice: productConfig.unitPrice,
    totalValue: totals.totalValue,
    currency: productConfig.currency,
    productId: productConfig.id,
    productName: productConfig.name,
    productCategory: productConfig.category,
    postId: productConfig.postId,
    postType: productConfig.postType,
    note: input.note,
    fbp,
    fbc,
    clientIp,
    clientUserAgent,
    capiAttempts: 0,
    marketingJson,
    clientInfoJson,
    itemsJson,
  };

  let dbClient: ReturnType<typeof createTursoClient> | null = null;
  let dbSaved = false;
  if (tursoUrl && tursoToken) {
    try {
      dbClient = createTursoClient({ url: tursoUrl, authToken: tursoToken });
      await insertPendingOrder(dbClient, newOrderRow);
      dbSaved = true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unknown DB error';
      console.warn(
        `[Orders API] Skipping DB save for order_id=${orderId} (testing/unmigrated DB): ${errMsg}`
      );
    }
  } else {
    console.info(`[Orders API] No DB credentials set; running in stateless CAPI test mode.`);
  }

  // 6. Dispatch Meta Conversions API Purchase event asynchronously inside `waitUntil`.
  const metaConfig: MetaCapiConfig = {
    pixelId:
      (typeof runtimeEnv.META_PIXEL_ID === 'string' && runtimeEnv.META_PIXEL_ID.trim()) ||
      (typeof runtimeEnv.PUBLIC_META_PIXEL_ID === 'string' &&
        runtimeEnv.PUBLIC_META_PIXEL_ID.trim()) ||
      productConfig.metaPixelId ||
      '',
    accessToken: typeof runtimeEnv.META_ACCESS_TOKEN === 'string' ? runtimeEnv.META_ACCESS_TOKEN : '',
    testEventCode:
      typeof runtimeEnv.TEST_EVENT_CODE === 'string' ? runtimeEnv.TEST_EVENT_CODE : null,
    graphApiVersion:
      typeof runtimeEnv.META_GRAPH_API_VERSION === 'string'
        ? runtimeEnv.META_GRAPH_API_VERSION
        : null,
  };

  const backgroundTask = (async () => {
    try {
      if (dbSaved && dbClient) {
        await deliverOrderCapiAndRecord(dbClient, newOrderRow, metaConfig, productConfig);
      } else {
        const payload = await buildPurchaseCapiPayload(
          newOrderRow,
          productConfig,
          metaConfig.testEventCode
        );
        const result = await sendCapiRequest(payload, metaConfig);
        if (result.ok) {
          console.info(`[Meta CAPI] Delivered (no-db) event_id=${orderId} ${result.summary}`);
        } else {
          console.warn(`[Meta CAPI] Failed (no-db) event_id=${orderId} ${result.summary}`);
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`[Orders API] Unexpected background CAPI error order_id=${orderId}: ${errMsg}`);
    }
  })();

  if (locals?.cfContext && typeof locals.cfContext.waitUntil === 'function') {
    locals.cfContext.waitUntil(backgroundTask);
  } else {
    // Fallback for non-workerd unit test runners so the task is never lost
    await backgroundTask;
  }

  // 7. Return `{ ok, orderId, value, currency }` so the browser fires Meta Pixel Purchase
  //    with `{ eventID: orderId }` for deterministic deduplication.
  return jsonResponse({
    ok: true,
    orderId,
    value: totals.totalValue,
    currency: productConfig.currency,
  });
};

export const ALL: APIRoute = async () => {
  return jsonResponse({ ok: false, error: 'Method Not Allowed. Use POST.' }, 405);
};
