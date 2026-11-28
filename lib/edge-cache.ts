/**
 * Edge cache rules for the Cloudflare Worker (worker.ts), pure and unit-tested.
 *
 * Pages are rendered per request (CSP nonce, session-aware header), which costs Worker CPU on every
 * view. Logged-out visitors (most traffic, including crawlers and link-preview bots) all see the same
 * page, so worker.ts keeps a short-lived copy in the Cloudflare edge cache (Cache API) and only
 * renders on a miss. Logged-in visitors, anything with a session or referral cookie, mutations and
 * private pages always reach the app. The cached HTML carries its CSP header and nonce together, so
 * every copy stays self-consistent.
 */
import { SESSION_COOKIE } from "./session-token";
import { REFERRAL_COOKIE } from "./referral";

/** Seconds a logged-out copy of a live page (slot counts, registration state) may be served. */
export const PAGE_TTL = 60;
/** Mostly static, admin-edited text pages. */
export const CONTENT_TTL = 300;
/** Generated OG/leaderboard card images, sitemap, robots. */
export const IMAGE_TTL = 3600;
/** App icons and the web manifest. */
export const ICON_TTL = 86_400;
/** Uploaded files: keys contain a random UUID and are never overwritten. */
export const UPLOAD_TTL = 31_536_000;

const GAME = "[a-z0-9-]+";
const ID = "[A-Za-z0-9_-]+";

/** First match wins. Everything else (admin, dashboard, login, api, payments, /r/…) is never cached. */
const RULES: { pattern: RegExp; ttl: number; publicFile?: true }[] = [
  { pattern: /^\/api\/files\/.+$/, ttl: UPLOAD_TTL, publicFile: true },
  { pattern: new RegExp(`^/scrims/${ID}/opengraph-image[^/]*$`), ttl: IMAGE_TTL, publicFile: true },
  {
    pattern: new RegExp(`^/tournament/${GAME}/opengraph-image[^/]*$`),
    ttl: IMAGE_TTL,
    publicFile: true,
  },
  { pattern: new RegExp(`^/leaderboard/${GAME}/card/${ID}$`), ttl: IMAGE_TTL, publicFile: true },
  { pattern: /^\/(icons\/[a-z0-9]+|icon[^/]*|apple-icon[^/]*)$/, ttl: ICON_TTL, publicFile: true },
  { pattern: /^\/manifest\.webmanifest$/, ttl: ICON_TTL, publicFile: true },
  { pattern: /^\/(sitemap\.xml|robots\.txt)$/, ttl: IMAGE_TTL, publicFile: true },
  { pattern: /^\/(rules|faq|terms|privacy|refund-policy|contact)$/, ttl: CONTENT_TTL },
  { pattern: /^\/$/, ttl: PAGE_TTL },
  { pattern: new RegExp(`^/scrims(/${ID})?$`), ttl: PAGE_TTL },
  { pattern: new RegExp(`^/tournament(/${GAME}(/past)?)?$`), ttl: PAGE_TTL },
  { pattern: new RegExp(`^/leaderboard(/${GAME}(/seasons/${ID})?)?$`), ttl: PAGE_TTL },
  { pattern: new RegExp(`^/games(/${GAME})?$`), ttl: PAGE_TTL },
  { pattern: new RegExp(`^/(players|teams)/${ID}$`), ttl: PAGE_TTL },
];

function hasCookie(cookieHeader: string, name: string): boolean {
  return cookieHeader.split(";").some((part) => part.trim().startsWith(`${name}=`));
}

/**
 * How long this request's response may be shared from the edge cache, or 0 to always render.
 * Files and images are the same for everyone; pages only for visitors without a session.
 */
export function edgeCacheTtl(method: string, url: URL, headers: Headers): number {
  if (method !== "GET") return 0;
  // Server actions and other framework mutations.
  if (headers.has("next-action")) return 0;
  const rule = RULES.find((r) => r.pattern.test(url.pathname));
  if (!rule) return 0;
  if (rule.publicFile) return rule.ttl;
  const cookies = headers.get("cookie") ?? "";
  if (hasCookie(cookies, SESSION_COOKIE) || hasCookie(cookies, REFERRAL_COOKIE)) return 0;
  return rule.ttl;
}

/**
 * Cache key: the URL, plus the React Server Components variant headers for client-side navigations
 * (their `_rsc` query already hashes the router state, but the headers are added to be safe). The
 * full document and its RSC payload never share an entry.
 */
export function edgeCacheKey(url: URL, headers: Headers): string {
  const key = new URL(url.toString());
  key.hash = "";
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
