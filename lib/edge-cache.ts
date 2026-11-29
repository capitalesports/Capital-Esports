/**
 * Edge cache rules for the Cloudflare Worker (worker.ts), pure and unit-tested.
 *
 * Every page render costs far more Worker CPU than the Free plan's 10 ms (60 ms warm, several hundred
 * cold), so pages are served from the Cloudflare edge cache (Cache API) and rendered as rarely as
 * possible:
 * - `shared` pages are the same for everyone: the header's account menu is filled in by the browser
 *   (/api/me), so logged-in visitors get the cached copy too;
 * - `anonymous` pages show per-user content (registration panel, "my standing"), so only visitors
 *   without a session (or referral) cookie share a copy; logged-in visitors always reach the app;
 * - public files and generated images are the same for everyone.
 * A copy is fresh for `ttl` seconds; after that it is still served immediately for up to `stale`
 * seconds while worker.ts renders a new one in the background (stale-while-revalidate), so visitors
 * don't wait for, or pay for, a render. The cached HTML carries its CSP header and nonce together.
 */
import { SESSION_COOKIE } from "./session-token";
import { REFERRAL_COOKIE } from "./referral";

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;

/** Live pages (slot counts, registration state): fresh 1 minute, served stale up to a day. */
export const PAGE_TTL = MINUTE;
export const PAGE_STALE = DAY;
/** Mostly static, admin-edited text pages. */
export const CONTENT_TTL = 5 * MINUTE;
export const CONTENT_STALE = 7 * DAY;
/** Generated OG/leaderboard card images, sitemap, robots. */
export const IMAGE_TTL = HOUR;
export const IMAGE_STALE = DAY;
/** App icons and the web manifest. */
export const ICON_TTL = DAY;
export const ICON_STALE = 7 * DAY;
/** Uploaded files: keys contain a random UUID and are never overwritten. */
export const UPLOAD_TTL = 365 * DAY;

export type CacheScope = "public" | "shared" | "anonymous";

export interface EdgeCachePolicy {
  /** Seconds a copy counts as fresh. */
  ttl: number;
  /** Further seconds a stale copy may be served while a fresh one renders in the background. */
  stale: number;
  scope: CacheScope;
}

const GAME = "[a-z0-9-]+";
const ID = "[A-Za-z0-9_-]+";
const page = (ttl: number, stale: number, scope: CacheScope) => ({ ttl, stale, scope });

/** First match wins. Everything else (admin, dashboard, api, payments, /r/…) is never cached. */
const RULES: { pattern: RegExp; policy: EdgeCachePolicy }[] = [
  { pattern: /^\/api\/files\/.+$/, policy: page(UPLOAD_TTL, 0, "public") },
  {
    pattern: new RegExp(`^/scrims/${ID}/opengraph-image[^/]*$`),
    policy: page(IMAGE_TTL, IMAGE_STALE, "public"),
  },
  {
    pattern: new RegExp(`^/tournament/${GAME}/opengraph-image[^/]*$`),
    policy: page(IMAGE_TTL, IMAGE_STALE, "public"),
  },
  {
    pattern: new RegExp(`^/leaderboard/${GAME}/card/${ID}$`),
    policy: page(IMAGE_TTL, IMAGE_STALE, "public"),
  },
  {
    pattern: /^\/(icons\/[a-z0-9]+|icon[^/]*|apple-icon[^/]*|favicon\.ico)$/,
    policy: page(ICON_TTL, ICON_STALE, "public"),
  },
  { pattern: /^\/manifest\.webmanifest$/, policy: page(ICON_TTL, ICON_STALE, "public") },
  { pattern: /^\/(sitemap\.xml|robots\.txt)$/, policy: page(IMAGE_TTL, IMAGE_STALE, "public") },
  // Same for everyone (no per-user server content).
  {
    pattern: /^\/(rules|faq|terms|privacy|refund-policy|contact)$/,
    policy: page(CONTENT_TTL, CONTENT_STALE, "shared"),
  },
  { pattern: /^\/$/, policy: page(PAGE_TTL, PAGE_STALE, "shared") },
  { pattern: /^\/scrims$/, policy: page(PAGE_TTL, PAGE_STALE, "shared") },
  { pattern: /^\/tournament$/, policy: page(PAGE_TTL, PAGE_STALE, "shared") },
  { pattern: new RegExp(`^/tournament/${GAME}/past$`), policy: page(PAGE_TTL, PAGE_STALE, "shared") },
  { pattern: /^\/leaderboard$/, policy: page(PAGE_TTL, PAGE_STALE, "shared") },
  {
    pattern: new RegExp(`^/leaderboard/${GAME}/seasons/${ID}$`),
    policy: page(PAGE_TTL, PAGE_STALE, "shared"),
  },
  { pattern: new RegExp(`^/games(/${GAME})?$`), policy: page(PAGE_TTL, PAGE_STALE, "shared") },
  { pattern: new RegExp(`^/teams/${ID}$`), policy: page(PAGE_TTL, PAGE_STALE, "shared") },
  // Per-user content: shared only between visitors without a session.
  { pattern: new RegExp(`^/scrims/${ID}$`), policy: page(PAGE_TTL, PAGE_STALE, "anonymous") },
  { pattern: new RegExp(`^/tournament/${GAME}$`), policy: page(PAGE_TTL, PAGE_STALE, "anonymous") },
  { pattern: new RegExp(`^/leaderboard/${GAME}$`), policy: page(PAGE_TTL, PAGE_STALE, "anonymous") },
  { pattern: new RegExp(`^/players/${ID}$`), policy: page(PAGE_TTL, PAGE_STALE, "anonymous") },
  // Redirect logged-in visitors; signup also reads the referral cookie.
  { pattern: /^\/(login|signup)$/, policy: page(CONTENT_TTL, CONTENT_STALE, "anonymous") },
];

function hasCookie(cookieHeader: string, name: string): boolean {
  return cookieHeader.split(";").some((part) => part.trim().startsWith(`${name}=`));
}

/** How this request's response may be shared from the edge cache, or null to always render. */
export function edgeCachePolicy(method: string, url: URL, headers: Headers): EdgeCachePolicy | null {
  if (method !== "GET") return null;
  // Server actions and other framework mutations.
  if (headers.has("next-action")) return null;
  const rule = RULES.find((r) => r.pattern.test(url.pathname));
  if (!rule) return null;
  if (rule.policy.scope === "anonymous") {
    const cookies = headers.get("cookie") ?? "";
    if (hasCookie(cookies, SESSION_COOKIE) || hasCookie(cookies, REFERRAL_COOKIE)) return null;
  }
  return rule.policy;
}

/** Fresh-for seconds (0 = always render); kept for callers that only need the TTL. */
export function edgeCacheTtl(method: string, url: URL, headers: Headers): number {
  return edgeCachePolicy(method, url, headers)?.ttl ?? 0;
}

/** Header worker.ts stamps on stored copies: when the copy was rendered (ms since epoch). */
export const STORED_AT_HEADER = "x-edge-stored-at";

/** "fresh" → serve; "stale" → serve and re-render in the background; "expired" → render now. */
export function freshness(
  storedAtMs: number,
  nowMs: number,
  policy: Pick<EdgeCachePolicy, "ttl" | "stale">,
): "fresh" | "stale" | "expired" {
  if (!Number.isFinite(storedAtMs)) return "stale";
  const age = (nowMs - storedAtMs) / 1000;
  if (age < policy.ttl) return "fresh";
  if (age < policy.ttl + policy.stale) return "stale";
  return "expired";
}

/**
 * Cache key: the URL, plus the React Server Components variant headers for client-side navigations
 * (their `_rsc` query already hashes the router state, but the headers are added to be safe). The
 * full document and its RSC payload never share an entry.
 */
export function edgeCacheKey(url: URL, headers: Headers, buildId = ""): string {
  const key = new URL(url.toString());
  key.hash = "";
  // Pages name the build's hashed JS/CSS files: a new deploy starts with fresh entries.
  if (buildId) key.searchParams.set("__edge_build", buildId);
  if (headers.get("rsc") === "1") {
    key.searchParams.set("__edge_rsc", "1");
    for (const h of ["next-router-prefetch", "next-router-segment-prefetch", "next-url"]) {
      const v = headers.get(h);
      if (v) key.searchParams.set(`__edge_${h}`, v);
    }
  }
  return key.toString();
}

/** Only complete, successful, non-personal responses are stored. */
export function isStorableResponse(status: number, headers: Headers): boolean {
  if (status !== 200) return false;
  if (headers.has("set-cookie")) return false;
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  // An explicit "private" from a route handler (e.g. room credentials) always wins. Pages rendered
  // per request say "private, no-cache, no-store" too, so pages are told apart by content type.
  const type = (headers.get("content-type") ?? "").toLowerCase();
  const isPage = type.startsWith("text/html") || type.startsWith("text/x-component");
  if (!isPage && cc.includes("private")) return false;
  return true;
}
