import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { resolveProductConfig } from '../../config/product.ts';
import {
  extractMetaCookies,
  sendCapiRequest,
  sha256Hex,
  type MetaCapiConfig,
  type MetaCapiPayload,
  type MetaStandardEventName,
} from '../../lib/meta-capi.ts';

// Runs on-demand in Cloudflare Workers to forward browser funnel events
// (`PageView`, `ViewContent`, `InitiateCheckout`) to Meta Conversions API with real IP, UA, _fbp, _fbc.
export const prerender = false;

const ALLOWED_EVENTS = new Set<MetaStandardEventName>([
  'PageView',
  'ViewContent',
  'InitiateCheckout',
]);

const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export const POST: APIRoute = async ({ request, locals }) => {
  let body: Record<string, unknown>;
  try {
    const rawText = await request.text();
    if (rawText.length > 16 * 1024) {
      return jsonResponse({ ok: false, error: 'Payload too large' }, 413);
    }
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse({ ok: false, error: 'Expected JSON object' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'Malformed JSON' }, 400);
  }

  const eventName = typeof body.eventName === 'string' ? body.eventName.trim() : '';
  if (!ALLOWED_EVENTS.has(eventName as MetaStandardEventName)) {
    return jsonResponse({ ok: false, error: 'Unsupported eventName' }, 400);
  }

  const eventId =
    typeof body.eventId === 'string' && body.eventId.trim().length > 0
      ? body.eventId.trim().slice(0, 128)
      : crypto.randomUUID();

  const fbclid =
    typeof body.fbclid === 'string' && /^[A-Za-z0-9._\-~]{1,255}$/.test(body.fbclid.trim())
      ? body.fbclid.trim()
      : null;

  let eventSourceUrl: string | undefined;
  if (typeof body.pageUrl === 'string' && body.pageUrl.trim()) {
    try {
      const parsedUrl = new URL(body.pageUrl.trim());
      if (parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:') {
        eventSourceUrl = parsedUrl.toString().slice(0, 1000);
      }
    } catch {
      // ignore invalid URL
    }
  }
  if (!eventSourceUrl) {
    const referer = request.headers.get('Referer')?.trim();
    if (referer && (referer.startsWith('https://') || referer.startsWith('http://'))) {
      eventSourceUrl = referer.slice(0, 1000);
    }
  }

  const nowMs = Date.now();
  const eventTime = Math.floor(nowMs / 1000);

  const clientIp =
    request.headers.get('CF-Connecting-IP')?.trim() ||
    request.headers.get('cf-connecting-ip')?.trim() ||
    undefined;
  const clientUserAgent = request.headers.get('User-Agent')?.trim().slice(0, 512) || undefined;
  const { fbp, fbc } = extractMetaCookies(request.headers.get('Cookie'), fbclid, nowMs);

  const runtimeEnv = env as unknown as Record<string, unknown>;
  const productConfig = resolveProductConfig({
    PRODUCT_NAME: typeof runtimeEnv.PRODUCT_NAME === 'string' ? runtimeEnv.PRODUCT_NAME : undefined,
    PRODUCT_PRICE:
      typeof runtimeEnv.PRODUCT_PRICE === 'string' ? runtimeEnv.PRODUCT_PRICE : undefined,
    PRODUCT_CURRENCY:
      typeof runtimeEnv.PRODUCT_CURRENCY === 'string' ? runtimeEnv.PRODUCT_CURRENCY : undefined,
    PHONE_COUNTRY_CODE:
      typeof runtimeEnv.PHONE_COUNTRY_CODE === 'string'
        ? runtimeEnv.PHONE_COUNTRY_CODE
        : undefined,
  });

  const metaConfig: MetaCapiConfig = {
    pixelId:
      (typeof runtimeEnv.META_PIXEL_ID === 'string' && runtimeEnv.META_PIXEL_ID.trim()) ||
      (typeof runtimeEnv.PUBLIC_META_PIXEL_ID === 'string' &&
        runtimeEnv.PUBLIC_META_PIXEL_ID.trim()) ||
      productConfig.metaPixelId ||
      '',
    accessToken:
      typeof runtimeEnv.META_ACCESS_TOKEN === 'string' ? runtimeEnv.META_ACCESS_TOKEN : '',
    testEventCode:
      typeof runtimeEnv.TEST_EVENT_CODE === 'string' ? runtimeEnv.TEST_EVENT_CODE : null,
    graphApiVersion:
      typeof runtimeEnv.META_GRAPH_API_VERSION === 'string'
        ? runtimeEnv.META_GRAPH_API_VERSION
        : null,
  };

  const customData =
    body.customData && typeof body.customData === 'object' && !Array.isArray(body.customData)
      ? (body.customData as Record<string, unknown>)
      : undefined;

  const backgroundTask = (async () => {
    try {
      const countryHash = productConfig.countryIso2
        ? [await sha256Hex(productConfig.countryIso2)]
        : undefined;

      const payload: MetaCapiPayload = {
        data: [
          {
            event_name: eventName as MetaStandardEventName,
            event_time: eventTime,
            event_id: eventId,
            action_source: 'website',
            ...(eventSourceUrl ? { event_source_url: eventSourceUrl } : {}),
            user_data: {
              ...(countryHash ? { country: countryHash } : {}),
              ...(clientIp ? { client_ip_address: clientIp } : {}),
              ...(clientUserAgent ? { client_user_agent: clientUserAgent } : {}),
              ...(fbp ? { fbp } : {}),
              ...(fbc ? { fbc } : {}),
            },
            ...(customData && Object.keys(customData).length > 0
              ? { custom_data: customData }
              : {}),
          },
        ],
        ...(metaConfig.testEventCode?.trim()
          ? { test_event_code: metaConfig.testEventCode.trim() }
          : {}),
      };

      const res = await sendCapiRequest(payload, metaConfig);
      if (res.ok) {
        console.info(`[Meta CAPI] ${eventName} event_id=${eventId} ${res.summary}`);
      } else {
        console.warn(`[Meta CAPI] ${eventName} FAILED event_id=${eventId} ${res.summary}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Meta CAPI] Unexpected error on ${eventName}: ${msg}`);
    }
  })();

  if (locals?.cfContext && typeof locals.cfContext.waitUntil === 'function') {
    locals.cfContext.waitUntil(backgroundTask);
  } else {
    await backgroundTask;
  }

  return jsonResponse({ ok: true, eventId });
};

export const ALL: APIRoute = async () => {
  return jsonResponse({ ok: false, error: 'Method Not Allowed. Use POST.' }, 405);
};
