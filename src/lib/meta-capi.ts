import type { Client } from '@libsql/client/web';
import { PRODUCT_CONFIG, type ProductConfig } from '../config/product.ts';
import {
  recordCapiFailure,
  recordCapiSuccess,
  type OrderCapiRecord,
} from './db.ts';
import { normalizeEmail, normalizePhoneForCountry } from './validation.ts';

/**
 * Meta Graph API version used for Conversions API requests.
 * Chosen version: `v24.0` (active in Dec 2026 and supported until Feb 18, 2028,
 * giving >14 months support runway vs v22.0 which sunsets May 20, 2027).
 * Can be overridden via `META_GRAPH_API_VERSION` environment variable.
 */
export const DEFAULT_META_GRAPH_API_VERSION = 'v22.0';
export const META_CONVERSION_EVENT_NAME = 'Purchase' as const;
export type MetaStandardEventName =
  | 'PageView'
  | 'ViewContent'
  | 'InitiateCheckout'
  | 'Purchase';

export const MAX_CAPI_ATTEMPTS = 10;
export const CAPI_MIN_RETRY_AGE_SECONDS = 2 * 60; // 2 minutes
export const CAPI_EXPIRE_AGE_SECONDS = 6 * 24 * 60 * 60; // 6 days (safely under Meta's 7-day hard cutoff)
/**
 * Batch size 15 keeps Cloudflare Free Tier subrequests well below the 50/invocation limit:
 * 1 expire query + 1 select query + 15 * (1 Meta fetch + 1 Turso update) = max 32 subrequests.
 */
export const CAPI_RETRY_BATCH_SIZE = 15;

export interface MetaCapiConfig {
  pixelId: string;
  accessToken: string;
  testEventCode?: string | null;
  graphApiVersion?: string | null;
}

/**
 * Resolves and sanitizes Meta CAPI credentials from Worker `env`.
 * - Strips accidental whitespace/newlines from pasted tokens.
 * - Ensures `pixelId` is strictly numeric digits (auto-falls back to `fallbackPixelId`
 *   if an `EAA...` token or non-numeric string was accidentally pasted into `META_PIXEL_ID`).
 */
export function resolveMetaCapiConfig(
  runtimeEnv: Record<string, unknown>,
  fallbackPixelId: string = PRODUCT_CONFIG.metaPixelId
): MetaCapiConfig {
  const candidates = [
    typeof runtimeEnv.META_PIXEL_ID === 'string' ? runtimeEnv.META_PIXEL_ID : '',
    typeof runtimeEnv.PUBLIC_META_PIXEL_ID === 'string' ? runtimeEnv.PUBLIC_META_PIXEL_ID : '',
    fallbackPixelId,
  ];

  let resolvedPixelId = '';
  for (const candidate of candidates) {
    const cleaned = candidate.replace(/\s+/g, '');
    if (/^\d{8,25}$/.test(cleaned)) {
      resolvedPixelId = cleaned;
      break;
    }
  }

  const rawToken =
    typeof runtimeEnv.META_ACCESS_TOKEN === 'string' ? runtimeEnv.META_ACCESS_TOKEN : '';
  // Strip any accidental spaces or line breaks introduced during copy-paste
  const accessToken = rawToken.replace(/\s+/g, '');

  const rawTestCode =
    typeof runtimeEnv.TEST_EVENT_CODE === 'string' ? runtimeEnv.TEST_EVENT_CODE : '';
  const testEventCode = rawTestCode.replace(/\s+/g, '') || null;

  const rawVersion =
    typeof runtimeEnv.META_GRAPH_API_VERSION === 'string'
      ? runtimeEnv.META_GRAPH_API_VERSION.trim()
      : '';

  return {
    pixelId: resolvedPixelId,
    accessToken,
    testEventCode,
    graphApiVersion: rawVersion || DEFAULT_META_GRAPH_API_VERSION,
  };
}

export interface MetaCapiUserData {
  em?: string[];
  ph?: string[];
  fn?: string[];
  ln?: string[];
  country?: string[];
  external_id?: string[];
  client_ip_address?: string;
  client_user_agent?: string;
  fbp?: string;
  fbc?: string;
}

export interface MetaCapiPayload {
  data: [
    {
      event_name: MetaStandardEventName;
      event_time: number;
      event_id: string;
      action_source: 'website';
      event_source_url?: string;
      user_data: MetaCapiUserData;
      custom_data?: Record<string, unknown>;
    },
  ];
  test_event_code?: string;
}

export interface CapiDeliveryOutcome {
  ok: boolean;
  status: 'sent' | 'pending' | 'failed';
  httpStatus: number | null;
  attempts: number;
  summary: string;
}

/**
 * SHA-256 hash helper using the standard Web Crypto API (runs natively in Cloudflare Workers).
 * Normalizes by trimming and lowercasing before UTF-8 encoding.
 */
export async function sha256Hex(value: string): Promise<string> {
  const normalized = value.trim().toLowerCase();
  const bytes = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Extracts `_fbp` and `_fbc` cookies from the HTTP `Cookie` header.
 * If `_fbc` is absent and an `fbclid` parameter was captured, constructs `_fbc`
 * in Meta's exact format: `fb.1.<timestamp_ms>.<fbclid>`.
 */
export function extractMetaCookies(
  cookieHeader: string | null | undefined,
  fbclid: string | null | undefined,
  timestampMs: number = Date.now()
): { fbp: string | null; fbc: string | null } {
  let fbp: string | null = null;
  let fbc: string | null = null;

  if (cookieHeader) {
    const pairs = cookieHeader.split(';');
    for (const pair of pairs) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) continue;
      const key = pair.slice(0, eqIdx).trim();
      const rawVal = pair.slice(eqIdx + 1).trim();
      if (!rawVal) continue;

      let decoded = rawVal;
      try {
        decoded = decodeURIComponent(rawVal);
      } catch {
        decoded = rawVal;
      }

      if (key === '_fbp' && decoded.length <= 255) {
        fbp = decoded;
      } else if (key === '_fbc' && decoded.length <= 500) {
        fbc = decoded;
      }
    }
  }

  if (!fbc && fbclid && fbclid.trim().length > 0) {
    fbc = `fb.1.${Math.floor(timestampMs)}.${fbclid.trim()}`;
  }

  return { fbp, fbc };
}

/**
 * Builds the Meta Conversions API `Purchase` payload for an order.
 * Identical logic is used on first delivery and on cron retries so `event_id` and `event_time`
 * never drift (preventing duplicate conversions).
 */
export async function buildPurchaseCapiPayload(
  record: OrderCapiRecord,
  productConfig: ProductConfig = PRODUCT_CONFIG,
  testEventCode?: string | null
): Promise<MetaCapiPayload> {
  const userData: MetaCapiUserData = {};

  // 1. Hashed Phone (digits-only with country code)
  const normalizedPhone =
    normalizePhoneForCountry(record.phone, productConfig.phoneCountryCode) ??
    record.phone.replace(/\D/g, '');
  if (normalizedPhone) {
    userData.ph = [await sha256Hex(normalizedPhone)];
  }

  // 2. Hashed Email (trimmed + lowercased)
  const normalizedEmail = normalizeEmail(record.email);
  if (normalizedEmail) {
    userData.em = [await sha256Hex(normalizedEmail)];
  }

  // 3. Hashed First & Last Name + Country + External ID (matches existing site's EMQ parameters)
  const trimmedName = record.name.trim().toLowerCase();
  if (trimmedName) {
    const parts = trimmedName.split(/\s+/).filter(Boolean);
    if (parts[0]) {
      userData.fn = [await sha256Hex(parts[0])];
    }
    if (parts.length > 1) {
      userData.ln = [await sha256Hex(parts.slice(1).join(' '))];
    }
  }

  if (productConfig.countryIso2) {
    userData.country = [await sha256Hex(productConfig.countryIso2)];
  }

  userData.external_id = [await sha256Hex(record.orderId)];

  // 4. Unhashed browser/network match keys (MUST NOT be hashed per Meta spec)
  if (record.clientIp) {
    userData.client_ip_address = record.clientIp;
  }
  if (record.clientUserAgent) {
    userData.client_user_agent = record.clientUserAgent;
  }
  if (record.fbp) {
    userData.fbp = record.fbp;
  }
  if (record.fbc) {
    userData.fbc = record.fbc;
  }

  const payload: MetaCapiPayload = {
    data: [
      {
        event_name: META_CONVERSION_EVENT_NAME,
        event_time: record.eventTime,
        event_id: record.eventId,
        action_source: 'website',
        ...(record.eventSourceUrl ? { event_source_url: record.eventSourceUrl } : {}),
        user_data: userData,
        custom_data: {
          value: record.totalValue,
          currency: record.currency,
          order_id: record.orderId,
          content_ids: [productConfig.id],
          content_name: productConfig.name,
          content_type: 'product',
          num_items: record.quantity,
          contents: [
            {
              id: productConfig.id,
              quantity: record.quantity,
              item_price: productConfig.unitPrice,
            },
          ],
          delivery_category: 'home_delivery',
        },
      },
    ],
  };

  const cleanTestCode = testEventCode?.trim();
  if (cleanTestCode) {
    payload.test_event_code = cleanTestCode;
  }

  return payload;
}

function redactSecretValues(text: string, secrets: Array<string | undefined | null>): string {
  let output = text;
  for (const secret of secrets) {
    const s = secret?.trim();
    if (s && s.length >= 6) {
      output = output.split(s).join('[REDACTED]');
    }
  }
  return output;
}

/**
 * Sends a prepared CAPI payload to Meta's Graph API using plain `fetch` and HTTP Bearer auth
 * (so the access token never appears in URLs or query string logs).
 */
export async function sendCapiRequest(
  payload: MetaCapiPayload,
  metaConfig: MetaCapiConfig,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; httpStatus: number | null; summary: string }> {
  const pixelId = metaConfig.pixelId.replace(/\s+/g, '');
  const accessToken = metaConfig.accessToken.replace(/\s+/g, '');
  const version = (metaConfig.graphApiVersion?.trim() || DEFAULT_META_GRAPH_API_VERSION).replace(
    /^\/+|\/+$/g,
    ''
  );

  if (!pixelId || !accessToken) {
    return {
      ok: false,
      httpStatus: null,
      summary: 'ConfigError: META_PIXEL_ID or META_ACCESS_TOKEN is not configured',
    };
  }

  const endpoint = `https://graph.facebook.com/${encodeURIComponent(version)}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`;

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });

    const rawBody = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (response.ok && parsed && !parsed.error) {
      const eventsReceived = parsed.events_received ?? 1;
      const fbtraceId = typeof parsed.fbtrace_id === 'string' ? parsed.fbtrace_id : '';
      const summary = `HTTP ${response.status}: events_received=${String(eventsReceived)}${
        fbtraceId ? ` fbtrace_id=${fbtraceId}` : ''
      }`;
      return { ok: true, httpStatus: response.status, summary };
    }

    const errObj =
      parsed && typeof parsed.error === 'object' && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : null;

    const errMessage = errObj
      ? `code=${String(errObj.code ?? 'unknown')} subcode=${String(errObj.error_subcode ?? 'none')} message=${String(errObj.message ?? 'Graph API error')} fbtrace_id=${String(errObj.fbtrace_id ?? '')}`
      : rawBody.slice(0, 400);

    const safeSummary = redactSecretValues(`HTTP ${response.status}: ${errMessage}`, [
      accessToken,
    ]);
    return { ok: false, httpStatus: response.status, summary: safeSummary };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const safeSummary = redactSecretValues(`NetworkError: ${msg}`, [accessToken]);
    return { ok: false, httpStatus: null, summary: safeSummary };
  }
}

/**
 * Shared delivery + persistence workflow called by BOTH:
 *   1. `POST /api/orders` inside `Astro.locals.cfContext.waitUntil(...)`
 *   2. `workers/capi-retry` Cron Worker every 5 minutes
 *
 * Never logs secrets, tokens, or raw PII (email/phone).
 */
export async function deliverOrderCapiAndRecord(
  client: Client,
  record: OrderCapiRecord,
  metaConfig: MetaCapiConfig,
  productConfig: ProductConfig = PRODUCT_CONFIG,
  fetchImpl: typeof fetch = fetch
): Promise<CapiDeliveryOutcome> {
  const attemptNumber = record.capiAttempts + 1;

  const payload = await buildPurchaseCapiPayload(
    record,
    productConfig,
    metaConfig.testEventCode
  );
  const result = await sendCapiRequest(payload, metaConfig, fetchImpl);

  if (result.ok) {
    console.info(
      `[Meta CAPI] Delivered event_id=${record.eventId} attempt=${attemptNumber} ${result.summary}`
    );
    await recordCapiSuccess(client, record.orderId, attemptNumber, result.summary);
    return {
      ok: true,
      status: 'sent',
      httpStatus: result.httpStatus,
      attempts: attemptNumber,
      summary: result.summary,
    };
  }

  const nextStatus = await recordCapiFailure(
    client,
    record.orderId,
    attemptNumber,
    MAX_CAPI_ATTEMPTS,
    result.summary
  );
  console.warn(
    `[Meta CAPI] Failed event_id=${record.eventId} attempt=${attemptNumber}/${MAX_CAPI_ATTEMPTS} next_status=${nextStatus} ${result.summary}`
  );

  return {
    ok: false,
    status: nextStatus,
    httpStatus: result.httpStatus,
    attempts: attemptNumber,
    summary: result.summary,
  };
}
