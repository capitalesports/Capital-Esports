/**
 * Cloudflare Cron Triggers → app cron routes (replaces vercel.json `crons`). worker.ts calls each
 * route with the CRON_SECRET bearer token. Keep the keys equal to `triggers.crons` in wrangler.jsonc
 * (a unit test checks it). Schedules are UTC (IST = UTC + 5:30). The Free plan allows 5 triggers.
 */
export const CRON_ROUTES: Readonly<Record<string, readonly string[]>> = {
  // Match hours, 4:30 PM to 11:25 PM IST, every 5 minutes: registration open/close, live, results
  // pending, 30-minute reminders, room notices, new-match alerts, unpaid slot expiry. Outside these
  // hours page views run the same catch-up, so the Neon database can sleep (DECISIONS M77).
  "*/5 11-17 * * *": ["/api/cron/match-status", "/api/cron/payment-expiry"],
  // Daily safety net at 8:30 AM IST (the old Vercel Hobby schedule).
  "0 3 * * *": ["/api/cron/match-status", "/api/cron/payment-expiry"],
  // 3:00 AM IST: payment reconciliation.
  "30 21 * * *": ["/api/cron/reconcile"],
  // 12:05 AM IST: season rollover and housekeeping.
  "35 18 * * *": ["/api/cron/season-end"],
};
