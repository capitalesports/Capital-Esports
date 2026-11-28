import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { SECURITY_HEADERS } from "./lib/security-headers";

/** Set by `npm run cf:build` (the Cloudflare Workers build through @opennextjs/cloudflare). */
const CLOUDFLARE_BUILD = process.env.CLOUDFLARE_BUILD === "1";

/** Image routes read fonts and delivered artwork from disk on Node (`next start`); ship those files. */
const IMAGE_ROUTE_FILES = ["./public/og-fonts/**", "./public/art/**"];

/**
 * Optional public settings. An unset NEXT_PUBLIC_* variable is left as a runtime lookup, so the
 * code behind it (the lazily loaded Sentry SDK, the Firebase client) still ships; defaulting to ""
 * lets the build drop it, the same on CI as with an empty value in .env.
 */
const OPTIONAL_PUBLIC_ENV = [
  "NEXT_PUBLIC_SENTRY_DSN",
  "NEXT_PUBLIC_FIREBASE_API_KEY",
  "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN",
  "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
  "NEXT_PUBLIC_FIREBASE_APP_ID",
  "NEXT_PUBLIC_PHONE_LOGIN",
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  env: Object.fromEntries(OPTIONAL_PUBLIC_ENV.map((key) => [key, process.env[key] ?? ""])),
  // Dev only: lets friends test through a temporary Cloudflare tunnel (npx cloudflared / trycloudflare).
  allowedDevOrigins: ["*.trycloudflare.com"],
  // No paid image optimizer on Workers: artwork is pre-sized WebP from scripts/sync-art.mjs and
  // uploads are downscaled in the browser before upload, so images are served as they are.
  images: { unoptimized: true },
  // Cloudflare: Turbopack copies shared server code into every layer's chunks (pages, route handlers,
  // actions). Left external, these are bundled once by the Worker build instead of 3–4 times.
  // Not zod (bundled whole as an external: larger than the tree-shaken copies) and not ESM-only
  // packages such as jose (an ESM external makes the proxy an async module, which breaks it on Workers).
  serverExternalPackages: CLOUDFLARE_BUILD
    ? ["@prisma/adapter-neon", "@prisma/adapter-pg", "@neondatabase/serverless", "pg"]
    : [],
  turbopack: CLOUDFLARE_BUILD
    ? {
        // Workers can't compile WebAssembly at runtime: use the Prisma client generated with
        // runtime = "workerd" (static .wasm import; see prisma/schema.prisma).
        resolveAlias: { "@/generated/prisma/client": "./generated/prisma-workerd/client.ts" },
      }
    : undefined,
  outputFileTracingIncludes: {
    // On Workers, `pg` (non-Neon databases, e.g. the local e2e database) loads its socket layer from
    // pg-cloudflare, which Node's trace doesn't see. Global key: all server routes.
    ...(CLOUDFLARE_BUILD ? { "/*": ["./node_modules/pg-cloudflare/**/*"] } : {}),
    "/scrims/[id]/opengraph-image*": IMAGE_ROUTE_FILES,
    "/tournament/[game]/opengraph-image*": IMAGE_ROUTE_FILES,
    "/leaderboard/[game]/card/[userId]": IMAGE_ROUTE_FILES,
    "/icons/[size]": IMAGE_ROUTE_FILES,
    "/icon*": IMAGE_ROUTE_FILES,
    "/apple-icon*": IMAGE_ROUTE_FILES,
  },
  experimental: {
    serverActions: {
      // Screenshots are downscaled client-side; this leaves headroom for 5 MB originals in dev.
      bodySizeLimit: "6mb",
    },
  },
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

// Sentry: only wraps the build when a DSN is configured (keeps the Worker bundle small otherwise);
// source maps are uploaded only when SENTRY_AUTH_TOKEN/ORG/PROJECT are set.
export default process.env.NEXT_PUBLIC_SENTRY_DSN
  ? withSentryConfig(nextConfig, {
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: !process.env.CI,
      sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
      telemetry: false,
    })
  : nextConfig;
