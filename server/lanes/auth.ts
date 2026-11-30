import "server-only";
import { z } from "zod";
import { getGoogleVerifier } from "@/server/auth/google-verifier";
import { getOtpVerifier } from "@/server/auth/otp-verifier";
import { claimReferralFromRequest } from "@/server/auth/referral-claim";
import { issueSessionCookie } from "@/server/auth/session-user";
import { assertSameOrigin, clientIp, errorJson, serializeCookie } from "@/server/http-core";
import { trackOnce } from "@/server/services/analytics";
import { limitSessionByIp, loginWithVerifiedPhone } from "@/server/services/auth";
import { loginWithEmailCode, requestEmailLogin } from "@/server/services/email";
import { loginWithGoogle } from "@/server/services/google-auth";
import { loginWithPassword } from "@/server/services/password-login";
import { confirmPasswordSignup, startPasswordSignup } from "@/server/services/password-signup";
import { parseInput } from "@/server/validation";

/**
 * The /api/auth/* POST routes as framework-free handlers (standard Request → Response). The Next.js
 * route files and the Worker lanes in worker.ts both call these, so the two can't drift apart: the
 * Worker answers them without Next.js to stay within the Free plan's 10 ms of CPU (DECISIONS M80).
 */

export interface AuthLaneOptions {
  /** Legacy scrypt check run outside this invocation (see loginWithPassword). */
  verifyLegacyPassword?: (password: string, stored: string) => Promise<boolean>;
}

const idTokenSchema = z.object({ idToken: z.string().min(10).max(5000) });

const body = (request: Request) => request.json().catch(() => null);

async function loggedIn(
  userId: string,
  payload: Record<string, unknown>,
  extraCookies: (string | null)[] = [],
): Promise<Response> {
  const cookie = await issueSessionCookie(userId);
  const res = Response.json(payload);
  res.headers.append("Set-Cookie", serializeCookie(cookie.name, cookie.value, cookie.options));
  for (const c of extraCookies) if (c) res.headers.append("Set-Cookie", c);
  return res;
}

/** POST /api/auth/password — staff and players with a password (DECISIONS M18, M38). */
export async function passwordLogin(request: Request, options: AuthLaneOptions = {}) {
  try {
    assertSameOrigin(request);
    const ip = clientIp(request.headers);
    await limitSessionByIp(ip);
    const user = await loginWithPassword(await body(request), ip, {
      verifyLegacy: options.verifyLegacyPassword,
    });
    await trackOnce("LOGIN", user.id);
    return loggedIn(user.id, { ok: true, isNew: false, needsProfile: !user.profileComplete });
  } catch (e) {
    return errorJson(e);
  }
}

/** POST /api/auth/session — a verified Firebase phone ID token for our session cookie. */
export async function phoneLogin(request: Request) {
  try {
    assertSameOrigin(request);
    await limitSessionByIp(clientIp(request.headers));
    const { idToken } = parseInput(idTokenSchema, await body(request));
    const { phone } = await getOtpVerifier().verify(idToken);
    const user = await loginWithVerifiedPhone(phone);
    await trackOnce("LOGIN", user.id);
    if (user.profileComplete) await trackOnce("PROFILE_COMPLETE", user.id);
    const referral = user.isNew ? await claimReferralFromRequest(user.id, request.headers) : null;
    return loggedIn(user.id, { ok: true, isNew: user.isNew, needsProfile: !user.profileComplete }, [
      referral,
    ]);
  } catch (e) {
    return errorJson(e);
  }
}

/** POST /api/auth/google — "Continue with Google" (DECISIONS M29, M31). */
export async function googleLogin(request: Request) {
  try {
    assertSameOrigin(request);
    await limitSessionByIp(clientIp(request.headers));
    const { idToken } = parseInput(idTokenSchema, await body(request));
    const profile = await getGoogleVerifier().verify(idToken);
    const user = await loginWithGoogle(profile);
    await trackOnce("LOGIN", user.id);
    if (user.profileComplete) await trackOnce("PROFILE_COMPLETE", user.id);
    const referral = user.isNew ? await claimReferralFromRequest(user.id, request.headers) : null;
    return loggedIn(user.id, { ok: true, isNew: user.isNew, needsProfile: !user.profileComplete }, [
      referral,
    ]);
  } catch (e) {
    return errorJson(e);
  }
}

/** POST /api/auth/email/request — email a login code (same answer for unknown emails). */
export async function emailLoginRequest(request: Request) {
  try {
    assertSameOrigin(request);
    const input = await body(request);
    const { email } = await requestEmailLogin(input, clientIp(request.headers));
    return Response.json({ ok: true, email });
  } catch (e) {
    return errorJson(e);
  }
}

/** POST /api/auth/email/verify — an emailed login code for our session cookie. */
export async function emailLoginVerify(request: Request) {
  try {
    assertSameOrigin(request);
    await limitSessionByIp(clientIp(request.headers));
    const user = await loginWithEmailCode(await body(request));
    await trackOnce("LOGIN", user.id);
    return loggedIn(user.id, { ok: true, isNew: false, needsProfile: !user.profileComplete });
  } catch (e) {
    return errorJson(e);
  }
}

/** POST /api/auth/signup — username, email, date of birth and password: emails a code (M38). */
export async function signupStart(request: Request) {
  try {
    assertSameOrigin(request);
    const input = await body(request);
    const { email } = await startPasswordSignup(input, clientIp(request.headers));
    return Response.json({ ok: true, email });
  } catch (e) {
    return errorJson(e);
  }
}

/** POST /api/auth/signup/verify — finish an email + password sign-up with the code, log in. */
export async function signupVerify(request: Request) {
  try {
    assertSameOrigin(request);
    await limitSessionByIp(clientIp(request.headers));
    const user = await confirmPasswordSignup(await body(request));
    await trackOnce("LOGIN", user.id);
    const referral = await claimReferralFromRequest(user.id, request.headers);
    return loggedIn(user.id, { ok: true, isNew: true, needsProfile: !user.profileComplete }, [
      referral,
    ]);
  } catch (e) {
    return errorJson(e);
  }
}

/** Worker lane table: path → handler (POST only). */
export const AUTH_LANES: Record<
  string,
  (request: Request, options: AuthLaneOptions) => Promise<Response>
> = {
  "/api/auth/password": passwordLogin,
  "/api/auth/session": phoneLogin,
  "/api/auth/google": googleLogin,
  "/api/auth/email/request": emailLoginRequest,
  "/api/auth/email/verify": emailLoginVerify,
  "/api/auth/signup": signupStart,
  "/api/auth/signup/verify": signupVerify,
};
