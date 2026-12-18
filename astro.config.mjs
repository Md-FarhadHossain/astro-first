import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  // Static by default: landing page is prerendered to static HTML/CSS at build time
  // and served directly by Cloudflare Workers Static Assets at $0 cost.
  // Only `src/pages/api/orders.ts` opts into on-demand execution (`prerender = false`).
  output: 'static',
  session: false,
  adapter: cloudflare({
    // Avoid provisioning paid Cloudflare Images bindings; stay strictly on Free Tier.
    imageService: 'passthrough',
  }),
  security: {
    // Allow cross-origin / same-origin fetch JSON POSTs cleanly without Astro form-origin false positives;
    // our endpoint validates input, content-type, and honeypot explicitly.
    checkOrigin: false,
  },
});
