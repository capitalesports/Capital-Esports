import "server-only";

/** At most one catch-up run per server instance in this window. */
export const CATCH_UP_INTERVAL_MS = 20_000;

let lastRun = 0;

/** Global hook worker.ts sets to run the catch-up jobs outside the current invocation. */
export const CATCH_UP_OFFLOAD = "__capitalCatchUpOffload";

/**
 * Cloudflare runs many short-lived isolates, each with its own `lastRun`. The edge cache (shared by
 * a data centre's isolates; a no-op on *.workers.dev) holds a marker for the window, so one run per
 * window per data centre is enough. Not a strict lock: an occasional double run is harmless because
 * every transition is a conditional update. Node has no `caches` global and skips this.
 */
async function ranRecentlyElsewhere(): Promise<boolean> {
  const edge = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!edge) return false;
  const key = new Request("https://status-catch-up.internal/marker");
  try {
    if (await edge.match(key)) return true;
    const ttl = Math.ceil(CATCH_UP_INTERVAL_MS / 1000);
    await edge.put(key, new Response("1", { headers: { "Cache-Control": `max-age=${ttl}` } }));
  } catch {
    // Cache unavailable: run anyway.
  }
  return false;
}
let running: Promise<void> | null = null;

/**
 * Apply time-driven match transitions (registration opens/closes, live, results pending) right when
 * a page or registration needs them, instead of waiting for the next 5-minute cron (DECISIONS M27).
 * Throttled per instance; a concurrent caller skips (the run already in progress covers it). Failures are logged, never thrown: the
 * cron job remains the safety net. Off in unit/integration tests, which drive the job themselves.
 */
export async function catchUpMatchStatuses(now = Date.now()): Promise<void> {
  if (process.env.VITEST || process.env.STATUS_CATCH_UP === "off") return;
  // Another request's run is in progress: don't wait on it. On Workers a promise created by one
  // request never settles in another once the first has ended (e.g. cut off for CPU), which hung
  // the waiting request (DECISIONS M86).
  if (running) return;
  if (now - lastRun < CATCH_UP_INTERVAL_MS) return;
  lastRun = now;
  running = (async () => {
    try {
      if (await ranRecentlyElsewhere()) return;
      // On Cloudflare the Worker runs the jobs in a separate invocation, with its own 10 ms CPU
      // budget, and this request just waits for it (DECISIONS M80). Elsewhere: right here.
      const offload = (globalThis as { [CATCH_UP_OFFLOAD]?: () => Promise<void> })[
        CATCH_UP_OFFLOAD
      ];
      await (offload ? offload() : runCatchUpJobs(new Date(now)));
    } catch (e) {
      console.error("[status catch-up] failed", e);
    } finally {
      running = null;
    }
  })();
  return running;
}

/** The catch-up jobs themselves, unthrottled (also run by the Worker's internal lane). */
export async function runCatchUpJobs(now: Date): Promise<void> {
  // Loaded on use: the jobs import services that import these queries (no import cycle).
  const [{ runMatchStatusJob }, { runReminderJob }, { runPaymentExpiryJob }] = await Promise.all([
    import("./match-status-job"),
    import("./reminder-job"),
    import("./payment-jobs"),
  ]);
  await runMatchStatusJob(now);
  await runReminderJob(now);
  // New scrim / tournament alerts to every player (M64).
  const { runNewMatchAlerts } = await import("./new-match-alerts");
  await runNewMatchAlerts(now);
  // Unpaid entries lose their slot after the 10-minute window (the daily cron alone is too slow).
  await runPaymentExpiryJob(now);
  // Manual UPI payments (M54): slots whose proof never came in time are released.
  const { expireManualPayments } = await import("@/server/services/manual-payments");
  await expireManualPayments(now);
}
