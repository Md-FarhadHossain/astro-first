import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'astro-order-landing',
    compatibilityDate: '2026-12-01',
    observability: {
      enabled: true,
      redactQueryString: true,
    },
    env: {
      // Required secrets (set via `.dev.vars` locally and `wrangler secret put` / `cf` in prod)
      TURSO_URL: bindings.secret(),
      TURSO_TOKEN: bindings.secret(),
      META_PIXEL_ID: bindings.secret(),
      META_ACCESS_TOKEN: bindings.secret(),

      // Optional non-secret defaults (override via secrets or text bindings as needed)
      META_GRAPH_API_VERSION: bindings.text('v24.0'),
    },
  },
});
