import type { Instrumentation } from "next";

/**
 * NEXT_PUBLIC_SENTRY_DSN is inlined at build time (next.config.ts `env`, "" when unset), so without a
 * DSN the Sentry server SDK is dead code and stays out of the Cloudflare Worker bundle.
 */
const sentryDsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

export async function register() {
  if (sentryDsn && (process.env.NEXT_RUNTIME === "nodejs" || process.env.NEXT_RUNTIME === "edge")) {
    await import("./sentry.server.config");
  }
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NODE_ENV === "development") {
    startLocalCron();
  }
}

/**
 * Local dev has no scheduler: call the match-status cron route every 30 s so registration opens,
 * closes and goes live on time while `npm run dev` runs (DECISIONS M27). Production uses the
 * Cloudflare Cron Triggers in wrangler.jsonc.
 */
function startLocalCron() {
  const g = globalThis as { __localCron?: ReturnType<typeof setInterval> };
  const secret = process.env.CRON_SECRET;
  if (g.__localCron || !secret) return;
  const url = `http://localhost:${process.env.PORT ?? 3100}/api/cron/match-status`;
  g.__localCron = setInterval(() => {
    fetch(url, { headers: { authorization: `Bearer ${secret}` } }).catch(() => {
      // Server still starting or restarting: the next tick tries again.
    });
  }, 30_000);
}

/** Reports server component / route handler errors to Sentry (no-op without a DSN). */
export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  if (!sentryDsn) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.captureRequestError(...args);
};
