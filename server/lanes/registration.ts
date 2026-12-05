import "server-only";
import { assertUser } from "@/lib/roles";
import { SESSION_COOKIE, toActor, userFromSessionToken } from "@/server/auth/session-user";
import { AppError, isAppError } from "@/server/errors";
import { assertSameOrigin, requestCookie } from "@/server/http-core";
import {
  cancelRegistration,
  leaveRoster,
  registerForMatch,
  respondToRoster,
  setSubstitutes,
} from "@/server/services/registration";
import type { Actor } from "@/lib/roles";

/**
 * POST /api/registration — scrim and tournament registration (with its waitlist), roster answers,
 * cancelling, leaving a roster. Same services, results and messages as the server actions in
 * app/(site)/scrims/[id]/actions.ts (kept for pages from older builds), but as a plain JSON route
 * the Worker answers without Next.js (DECISIONS M80). Framework-free: the Next.js route file and the
 * Worker lane both call `registrationLane`. Body: `{ op, input }`.
 */

export type RegistrationResult =
  | { ok: true; data: unknown; message?: string }
  | { ok: false; code: string; error: string; fieldErrors?: Record<string, string[]> };

const OPS: Record<
  string,
  { run: (actor: Actor, input: unknown) => Promise<unknown>; message?: (input: unknown) => string }
> = {
  register: { run: (actor, input) => registerForMatch(actor, input as never) },
  respond: {
    run: (actor, input) => respondToRoster(actor, input as never),
    message: (input) =>
      (input as { accept?: unknown } | null)?.accept ? "Spot confirmed" : "Invitation declined",
  },
  cancel: {
    run: async (actor, input) => {
      await cancelRegistration(actor, input as never);
    },
    message: () => "Registration cancelled",
  },
  leave: {
    run: async (actor, input) => {
      await leaveRoster(actor, input as never);
    },
    message: () => "You left the roster.",
  },
  /** The captain's substitutes, until registration closes (DECISIONS M84). */
  substitutes: {
    run: (actor, input) => setSubstitutes(actor, input as never),
    message: () => "Substitutes saved",
  },
};

export const REGISTRATION_OPS = Object.keys(OPS);

const NO_STORE = { "Cache-Control": "private, no-store" };

export async function registrationLane(request: Request): Promise<Response> {
  let result: RegistrationResult;
  try {
    // Server actions get Next.js's own origin check; this JSON route checks it itself.
    assertSameOrigin(request);
    const body = (await request.json().catch(() => null)) as {
      op?: unknown;
      input?: unknown;
    } | null;
    const user = await userFromSessionToken(requestCookie(request.headers, SESSION_COOKIE));
    const actor = assertUser(user ? toActor(user) : null);
    const op = typeof body?.op === "string" && Object.hasOwn(OPS, body.op) ? OPS[body.op]! : null;
    if (!op) throw new AppError("VALIDATION", "Unknown registration request.");
    // The services validate `input` with Zod and check ownership, exactly as for the actions.
    const data = await op.run(actor, body?.input);
    result = { ok: true, data, message: op.message?.(body?.input) };
  } catch (e) {
    // Same conversion as runAction (server/action.ts).
    if (isAppError(e)) {
      result = { ok: false, code: e.code, error: e.message, fieldErrors: e.fieldErrors };
    } else {
      console.error(e);
      result = { ok: false, code: "INTERNAL", error: "Something went wrong. Please try again." };
    }
  }
  return Response.json(result, { headers: NO_STORE });
}
