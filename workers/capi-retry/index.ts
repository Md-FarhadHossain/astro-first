import type { Client } from '@libsql/client/web';
import { resolveProductConfig } from '../../src/config/product.ts';
import {
  createTursoClient,
  expireStalePendingOrders,
  fetchRetryablePendingOrders,
} from '../../src/lib/db.ts';
import {
  CAPI_EXPIRE_AGE_SECONDS,
  CAPI_MIN_RETRY_AGE_SECONDS,
  CAPI_RETRY_BATCH_SIZE,
  DEFAULT_META_GRAPH_API_VERSION,
  MAX_CAPI_ATTEMPTS,
  deliverOrderCapiAndRecord,
  type MetaCapiConfig,
} from '../../src/lib/meta-capi.ts';

export interface RetryWorkerEnv {
  TURSO_URL: string;
  TURSO_TOKEN: string;
  META_PIXEL_ID: string;
  META_ACCESS_TOKEN: string;
  TEST_EVENT_CODE?: string;
  META_GRAPH_API_VERSION?: string;
  PRODUCT_NAME?: string;
  PRODUCT_PRICE?: string;
  PRODUCT_CURRENCY?: string;
  PHONE_COUNTRY_CODE?: string;
}

export interface RetryBatchSummary {
  expiredCount: number;
  selectedCount: number;
  sentCount: number;
  pendingCount: number;
  failedCount: number;
}

/**
 * Core retry sweep logic (exported so unit/integration tests can run it deterministically
 * with a mock `fetch` and local database client).
 */
export async function runCapiRetrySweep(
  client: Client,
  env: RetryWorkerEnv,
  nowUnixSec: number = Math.floor(Date.now() / 1000),
  fetchImpl: typeof fetch = fetch
): Promise<RetryBatchSummary> {
  // 1. Mark pending orders older than ~6 days as 'expired' (Meta rejects events > 7 days old)
  const expiredCount = await expireStalePendingOrders(
    client,
    nowUnixSec,
    CAPI_EXPIRE_AGE_SECONDS
  );

  // 2. Fetch a small batch of pending orders (attempts < 10, older than 2 minutes)
  //    Batch size 15 uses at most 32 subrequests total — safely below the 50/run Free Tier limit.
  const pendingOrders = await fetchRetryablePendingOrders(client, {
    nowUnixSec,
    minAgeSeconds: CAPI_MIN_RETRY_AGE_SECONDS,
    expireAgeSeconds: CAPI_EXPIRE_AGE_SECONDS,
    maxAttempts: MAX_CAPI_ATTEMPTS,
    batchSize: CAPI_RETRY_BATCH_SIZE,
  });

  if (pendingOrders.length === 0) {
    console.info(`[CAPI Retry Cron] Sweep complete: expired=${expiredCount} selected=0`);
    return {
      expiredCount,
      selectedCount: 0,
      sentCount: 0,
      pendingCount: 0,
      failedCount: 0,
    };
  }

  const productConfig = resolveProductConfig({
    PRODUCT_NAME: env.PRODUCT_NAME,
    PRODUCT_PRICE: env.PRODUCT_PRICE,
    PRODUCT_CURRENCY: env.PRODUCT_CURRENCY,
    PHONE_COUNTRY_CODE: env.PHONE_COUNTRY_CODE,
  });

  const metaConfig: MetaCapiConfig = {
    pixelId: env.META_PIXEL_ID ?? '',
    accessToken: env.META_ACCESS_TOKEN ?? '',
    testEventCode: env.TEST_EVENT_CODE ?? null,
    graphApiVersion: env.META_GRAPH_API_VERSION ?? DEFAULT_META_GRAPH_API_VERSION,
  };

  let sentCount = 0;
  let pendingCount = 0;
  let failedCount = 0;

  // 3. Resend sequentially via the shared delivery module and record each outcome
  for (const order of pendingOrders) {
    const outcome = await deliverOrderCapiAndRecord(
      client,
      order,
      metaConfig,
      productConfig,
      fetchImpl
    );
    if (outcome.status === 'sent') {
      sentCount++;
    } else if (outcome.status === 'failed') {
      failedCount++;
    } else {
      pendingCount++;
    }
  }

  console.info(
    `[CAPI Retry Cron] Sweep complete: expired=${expiredCount} selected=${pendingOrders.length} sent=${sentCount} pending=${pendingCount} failed=${failedCount}`
  );

  return {
    expiredCount,
    selectedCount: pendingOrders.length,
    sentCount,
    pendingCount,
    failedCount,
  };
}

export default {
  async scheduled(
    _controller: ScheduledController,
    env: RetryWorkerEnv,
    ctx: ExecutionContext
  ): Promise<void> {
    if (!env.TURSO_URL || !env.TURSO_TOKEN) {
      console.error('[CAPI Retry Cron] Missing TURSO_URL or TURSO_TOKEN secret.');
      return;
    }

    const client = createTursoClient({
      url: env.TURSO_URL,
      authToken: env.TURSO_TOKEN,
    });

    ctx.waitUntil(runCapiRetrySweep(client, env));
  },

  async fetch(): Promise<Response> {
    return new Response('Not Found', {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
    });
  },
};
