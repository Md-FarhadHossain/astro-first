import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'astro-first',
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

      // Optional non-secret defaults (override as needed)
      META_GRAPH_API_VERSION: bindings.text('v22.0'),
      // Active Meta Events Manager -> Test Events code. Set to '' when running live ads!
      TEST_EVENT_CODE: bindings.text('TEST86297'),
    },
  },
});
