/// <reference types="@astrojs/cloudflare/types.d.ts" />

declare module 'cloudflare:workers' {
  export interface WorkerEnv {
    TURSO_URL?: string;
    TURSO_TOKEN?: string;
    META_PIXEL_ID?: string;
    PUBLIC_META_PIXEL_ID?: string;
    META_ACCESS_TOKEN?: string;
    TEST_EVENT_CODE?: string;
    META_GRAPH_API_VERSION?: string;
    PRODUCT_NAME?: string;
    PRODUCT_PRICE?: string;
    PRODUCT_CURRENCY?: string;
    PHONE_COUNTRY_CODE?: string;
    ASSETS?: Fetcher;
    [key: string]: unknown;
  }
  export const env: WorkerEnv;
}
