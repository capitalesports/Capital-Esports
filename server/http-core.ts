import "server-only";
import { AppError, isAppError } from "./errors";

/**
 * Framework-free HTTP helpers (standard Request/Response only), shared by the Next.js route handlers
 * and the Worker lanes in worker.ts that answer the same routes without Next.js (DECISIONS M79/M80).
 */

/**
 * Best-effort client IP for rate limits. Cloudflare sets CF-Connecting-IP and passes a client-sent
 * X-Forwarded-For through, so it must win; Vercel overwrites x-forwarded-for (first entry = client).
 */
export function clientIp(headers: Headers): string {
  const cf = headers.get("cf-connecting-ip");
  if (cf) return cf.trim();
  const fwd = headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return headers.get("x-real-ip") ?? "unknown";
}

/**
 * CSRF defence for route handlers that mutate state with cookies:
 * the Origin (or Referer) must match the request host.
 */
export function assertSameOrigin(request: Request): void {
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const origin = request.headers.get("origin") ?? request.headers.get("referer");
  if (!host || !origin) throw new AppError("FORBIDDEN", "Cross-site request blocked.");
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new AppError("FORBIDDEN", "Cross-site request blocked.");
  }
  if (originHost !== host) throw new AppError("FORBIDDEN", "Cross-site request blocked.");
}

/** The JSON body of an error response (AppError → its code/message, anything else → generic 500). */
export function errorBody(e: unknown): {
  status: number;
  body: { ok: false; code: string; error: string; fieldErrors?: Record<string, string[]> };
} {
  if (isAppError(e)) {
    return {
      status: e.status,
      body: { ok: false, code: e.code, error: e.message, fieldErrors: e.fieldErrors },
    };
  }
  console.error(e);
  return { status: 500, body: { ok: false, code: "INTERNAL", error: "Something went wrong." } };
}

export function errorJson(e: unknown): Response {
  const { status, body } = errorBody(e);
  return Response.json(body, { status });
}

export interface CookieOptions {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "lax" | "strict" | "none";
  path?: string;
  maxAge?: number;
}

/** A Set-Cookie value written the way Next.js's `res.cookies.set` writes it. */
export function serializeCookie(
  name: string,
  value: string,
  o: CookieOptions,
  now = Date.now(),
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (o.path) parts.push(`Path=${o.path}`);
  if (typeof o.maxAge === "number") {
    parts.push(`Expires=${new Date(now + o.maxAge * 1000).toUTCString()}`);
    parts.push(`Max-Age=${o.maxAge}`);
  }
  if (o.secure) parts.push("Secure");
  if (o.httpOnly) parts.push("HttpOnly");
  if (o.sameSite) parts.push(`SameSite=${o.sameSite}`);
  return parts.join("; ");
}

/** A Set-Cookie value that deletes the cookie, as Next.js's `res.cookies.delete` writes it. */
export function deleteCookie(name: string): string {
  return `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

/** A cookie's value from the request's Cookie header (undefined when absent). */
export function requestCookie(headers: Headers, name: string): string | undefined {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
