import "server-only";
import { verifyPassword } from "@/lib/password-hash";
import { runMatchStatusJob } from "@/server/jobs/match-status-job";
import { runNewMatchAlerts } from "@/server/jobs/new-match-alerts";
import { runPaymentExpiryJob, runReconciliationJob } from "@/server/jobs/payment-jobs";
import { runReminderJob } from "@/server/jobs/reminder-job";
import { runCatchUpJobs } from "@/server/jobs/status-catch-up";
import { pruneRateLimits } from "@/server/rate-limit";
import { expireManualPayments } from "@/server/services/manual-payments";
import { runSeasonRollover } from "@/server/services/seasons";
import { declareWinner } from "@/server/services/bracket-winner";
import { setRoomCredentials } from "@/server/services/matches";
import type { Actor } from "@/lib/roles";
import { offloadReply } from "./admin-offload";

/**
 * Work the Worker runs in a separate invocation through its own service binding (SELF), so each
 * piece gets its own Free-plan CPU budget (10 ms per invocation) instead of sharing the caller's
 * (DECISIONS M80): a legacy scrypt password check, the status catch-up that registration and page
 * renders ask for, and each scheduled job. Reached only through /__internal/* with a token derived
 * from SESSION_SECRET, never from outside.
 */

export const INTERNAL_PREFIX = "/__internal/";
export const INTERNAL_TOKEN_HEADER = "x-internal-token";

/** One scheduled job per invocation; the Cron Trigger runs a route's jobs in order. */
export const CRON_JOBS: Record<string, () => Promise<unknown>> = {
  "match-status": () => runMatchStatusJob(),
  reminders: () => runReminderJob(),
  "new-match-alerts": () => runNewMatchAlerts(),
  "payment-expiry": () => runPaymentExpiryJob(new Date()),
  "manual-payments": () => expireManualPayments(new Date()),
  reconcile: () => runReconciliationJob(),
  "season-rollover": () => runSeasonRollover(),
  "prune-rate-limits": () => pruneRateLimits(),
};

/** The jobs behind each cron route (same order as app/api/cron/<route>/route.ts). */
export const CRON_ROUTE_JOBS: Record<string, readonly string[]> = {
  "/api/cron/match-status": ["match-status", "reminders", "new-match-alerts"],
  "/api/cron/payment-expiry": ["payment-expiry", "manual-payments"],
  "/api/cron/reconcile": ["reconcile"],
  "/api/cron/season-end": ["season-rollover", "prune-rate-limits"],
};

/** Admin operations run in their own invocation (server/lanes/admin-offload.ts, DECISIONS M86). */
const ADMIN_OPS: Record<string, (actor: Actor, input: unknown) => Promise<unknown>> = {
  "declare-winner": declareWinner,
  "room-credentials": setRoomCredentials,
};

const tokens = new Map<string, string>();

/**
 * Hex SHA-256 of the secret with a fixed label (not the secret itself), cached per isolate. The
 * finished string is cached, not the promise: on Workers a promise another request created may
 * never settle in this one (DECISIONS M86).
 */
export async function internalToken(secret: string): Promise<string> {
  const known = tokens.get(secret);
  if (known) return known;
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`capital-internal:${secret}`),
  );
  const t = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  tokens.set(secret, t);
  return t;
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Handles POST /__internal/<name> (the caller already matched the prefix). */
export async function internalLane(request: Request, secret: string): Promise<Response> {
  const given = request.headers.get(INTERNAL_TOKEN_HEADER) ?? "";
  if (
    request.method !== "POST" ||
    secret.length < 32 ||
    !sameText(given, await internalToken(secret))
  ) {
    return new Response("Not found", { status: 404 });
  }
  const name = new URL(request.url).pathname.slice(INTERNAL_PREFIX.length);
  if (name === "scrypt") {
    const body = (await request.json().catch(() => null)) as {
      password?: unknown;
      stored?: unknown;
    } | null;
    if (
      typeof body?.password !== "string" ||
      typeof body.stored !== "string" ||
      !body.stored.startsWith("scrypt$")
    ) {
      return Response.json({ ok: false }, { status: 400 });
    }
    return Response.json({ ok: true, match: await verifyPassword(body.password, body.stored) });
  }
  const adminOp = ADMIN_OPS[name];
  if (adminOp) {
    // Heavy admin operations (DECISIONS M86): the server action already checked the staff member;
    // the actor comes from it (only this Worker holds the token).
    const body = (await request.json().catch(() => null)) as {
      actor?: { id?: unknown; role?: unknown };
      input?: unknown;
    } | null;
    const a = body?.actor;
    if (
      typeof a?.id !== "string" ||
      (a.role !== "ADMIN" && a.role !== "MODERATOR" && a.role !== "PLAYER")
    ) {
      return Response.json({ ok: false }, { status: 400 });
    }
    const actor: Actor = { id: a.id, role: a.role };
    return Response.json(await offloadReply(() => adminOp(actor, body?.input)));
  }
  if (name === "catch-up") {
    await runCatchUpJobs(new Date());
    return Response.json({ ok: true });
  }
  if (name.startsWith("cron/")) {
    const job = CRON_JOBS[name.slice("cron/".length)];
    if (!job) return new Response("Not found", { status: 404 });
    const result = await job();
    return Response.json({ ok: true, result });
  }
  return new Response("Not found", { status: 404 });
}

/** Calls an internal lane through the service binding; throws on a failed or cut-off invocation. */
export async function callInternal(
  self: { fetch(request: Request): Promise<Response> },
  secret: string,
  name: string,
  body?: unknown,
): Promise<unknown> {
  const res = await self.fetch(
    new Request(`https://internal.invalid${INTERNAL_PREFIX}${name}`, {
      method: "POST",
      headers: {
        [INTERNAL_TOKEN_HEADER]: await internalToken(secret),
        "content-type": "application/json",
      },
      body: JSON.stringify(body ?? {}),
    }),
  );
  if (!res.ok) throw new Error(`internal ${name}: HTTP ${res.status}`);
  return res.json();
}
