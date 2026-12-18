/// <reference types="@astrojs/cloudflare/types.d.ts" />

declare namespace Cloudflare {
  interface Env {
    TURSO_URL: string;
    TURSO_TOKEN: string;
    META_PIXEL_ID: string;
    META_ACCESS_TOKEN: string;
    META_GRAPH_API_VERSION: string;
    PUBLIC_META_PIXEL_ID?: string;
    TEST_EVENT_CODE?: string;
    PRODUCT_NAME?: string;
    PRODUCT_PRICE?: string;
    PRODUCT_CURRENCY?: string;
    PHONE_COUNTRY_CODE?: string;
    ASSETS?: Fetcher;
  }
}
