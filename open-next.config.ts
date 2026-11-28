import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

/**
 * @opennextjs/cloudflare settings. Pages here are dynamic (per-request CSP nonce, session-aware
 * layout) and nothing uses ISR or the data cache, so build-time prerenders are served read-only from
 * the static assets (no R2/KV/D1 cache needed, nothing to pay for on the Free plan). Anonymous HTML
 * is cached at the edge by worker.ts instead.
 */
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
