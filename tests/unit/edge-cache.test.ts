import { describe, expect, it } from "vitest";
import {
  CONTENT_TTL,
  copyFreshness,
  edgeCacheKey,
  edgeCachePolicy,
  edgeCacheTtl,
  freshness,
  ICON_TTL,
  IMAGE_TTL,
  isStorableResponse,
  PAGE_STALE,
  PAGE_TTL,
  SNAPSHOT_PREFIX,
  snapshotKey,
  UPLOAD_TTL,
} from "@/lib/edge-cache";

const site = (path: string) => new URL(path, "https://capitalesports.in");
const headers = (h: Record<string, string> = {}) => new Headers(h);
const ttl = (path: string, h: Record<string, string> = {}, method = "GET") =>
  edgeCacheTtl(method, site(path), headers(h));

describe("edgeCacheTtl", () => {
  it("shares user-agnostic pages with everyone, logged in or not", () => {
    for (const path of [
      "/",
      "/scrims",
      "/tournament",
      "/tournament/bgmi/past",
      "/leaderboard",
      "/leaderboard/bgmi/seasons/s1",
      "/games",
      "/games/free-fire",
      "/teams/t1",
    ]) {
      expect(ttl(path), path).toBe(PAGE_TTL);
      expect(ttl(path, { cookie: "session=abc.def.ghi" }), path).toBe(PAGE_TTL);
      expect(ttl(path, { cookie: "theme=x; ce_ref=CODE1" }), path).toBe(PAGE_TTL);
    }
    expect(ttl("/scrims?game=bgmi", { cookie: "other=1" })).toBe(PAGE_TTL);
    expect(ttl("/faq", { cookie: "session=abc" })).toBe(CONTENT_TTL);
  });

  it("shares per-user pages only between visitors without a session or referral cookie", () => {
    for (const path of [
      "/scrims/clx123abc",
      "/tournament/free-fire",
      "/leaderboard/valorant",
      "/players/u1",
    ]) {
      expect(ttl(path), path).toBe(PAGE_TTL);
      expect(ttl(path, { cookie: "session=abc.def.ghi" }), path).toBe(0);
      expect(ttl(path, { cookie: "theme=x; ce_ref=CODE1" }), path).toBe(0);
    }
    // Login and signup redirect logged-in visitors; signup also reads the referral cookie.
    expect(ttl("/login?returnTo=%2Fdashboard")).toBe(CONTENT_TTL);
    expect(ttl("/signup")).toBe(CONTENT_TTL);
    expect(ttl("/login", { cookie: "session=abc" })).toBe(0);
    expect(ttl("/signup", { cookie: "ce_ref=CODE1" })).toBe(0);
  });

  it("never caches private pages, admin, APIs, payments or referral links", () => {
    for (const path of [
      "/admin",
      "/admin/matches",
      "/dashboard",
      "/profile",
      "/notifications",
      "/refer",
      "/teams",
      "/search",
      "/payments/return",
      "/r/CODE1",
      "/api/me",
      "/api/health",
      "/api/keep-alive",
      "/api/matches/m1/room",
      "/api/auth/session",
      "/api/cron/match-status",
    ]) {
      expect(ttl(path), path).toBe(0);
      expect(ttl(path, { cookie: "session=abc" }), path).toBe(0);
    }
  });

  it("never caches mutations, HEAD or server actions", () => {
    expect(ttl("/scrims/m1", {}, "POST")).toBe(0);
    expect(ttl("/", {}, "HEAD")).toBe(0);
    expect(ttl("/scrims/m1", { "next-action": "abc" })).toBe(0);
  });

  it("shares files and generated images with everyone, logged in or not", () => {
    const cookie = { cookie: "session=abc" };
    expect(ttl("/api/files/avatars/u1/uuid.webp", cookie)).toBe(UPLOAD_TTL);
    expect(ttl("/scrims/m1/opengraph-image", cookie)).toBe(IMAGE_TTL);
    expect(ttl("/scrims/m1/opengraph-image-1a2b3c", cookie)).toBe(IMAGE_TTL);
    expect(ttl("/tournament/free-fire/opengraph-image", cookie)).toBe(IMAGE_TTL);
    expect(ttl("/leaderboard/bgmi/card/u1", cookie)).toBe(IMAGE_TTL);
    expect(ttl("/icons/192", cookie)).toBe(ICON_TTL);
    expect(ttl("/icon", cookie)).toBe(ICON_TTL);
    expect(ttl("/apple-icon", cookie)).toBe(ICON_TTL);
    expect(ttl("/favicon.ico", cookie)).toBe(ICON_TTL);
    expect(ttl("/manifest.webmanifest", cookie)).toBe(ICON_TTL);
    expect(ttl("/sitemap.xml", cookie)).toBe(IMAGE_TTL);
    expect(ttl("/robots.txt", cookie)).toBe(IMAGE_TTL);
  });

  it("does not match look-alike paths", () => {
    expect(ttl("/scrims/m1/edit")).toBe(0);
    expect(ttl("/tournament/free-fire/past/extra")).toBe(0);
    expect(ttl("/players")).toBe(0);
    expect(ttl("/admin/../scrims")).toBe(PAGE_TTL); // URL normalises to /scrims
  });
});

describe("edgeCacheKey", () => {
  it("keeps documents and RSC payloads apart", () => {
    const url = site("/scrims?game=bgmi");
    const doc = edgeCacheKey(url, headers());
    const rsc = edgeCacheKey(url, headers({ rsc: "1" }));
    const prefetch = edgeCacheKey(url, headers({ rsc: "1", "next-router-prefetch": "1" }));
    expect(doc).toBe("https://capitalesports.in/scrims?game=bgmi");
    expect(new Set([doc, rsc, prefetch]).size).toBe(3);
  });

  it("ignores cookies and other headers", () => {
    const url = site("/");
    expect(edgeCacheKey(url, headers({ cookie: "x=1", "user-agent": "bot" }))).toBe(
      edgeCacheKey(url, headers()),
    );
  });
});

describe("isStorableResponse", () => {
  const h = (o: Record<string, string>) => new Headers(o);
  it("stores successful pages and public files", () => {
    expect(
      isStorableResponse(
        200,
        h({
          "content-type": "text/html; charset=utf-8",
          "cache-control": "private, no-cache, no-store",
        }),
      ),
    ).toBe(true);
    expect(isStorableResponse(200, h({ "content-type": "text/x-component" }))).toBe(true);
    expect(
      isStorableResponse(200, h({ "content-type": "image/png", "cache-control": "public" })),
    ).toBe(true);
  });

  it("refuses errors, redirects, cookies and private non-page responses", () => {
    expect(isStorableResponse(404, h({ "content-type": "text/html" }))).toBe(false);
    expect(isStorableResponse(307, h({}))).toBe(false);
    expect(isStorableResponse(200, h({ "content-type": "text/html", "set-cookie": "a=b" }))).toBe(
      false,
    );
    expect(
      isStorableResponse(
        200,
        h({ "content-type": "application/json", "cache-control": "private, no-store" }),
      ),
    ).toBe(false);
  });
});

describe("stale-while-revalidate", () => {
  const policy = { ttl: 60, stale: 3600 };
  const t0 = Date.UTC(2026, 10, 29, 12, 0, 0);
  it("is fresh within the TTL, stale within the stale window, then expired", () => {
    expect(freshness(t0, t0 + 59_000, policy)).toBe("fresh");
    expect(freshness(t0, t0 + 61_000, policy)).toBe("stale");
    expect(freshness(t0, t0 + 3_659_000, policy)).toBe("stale");
    expect(freshness(t0, t0 + 3_661_000, policy)).toBe("expired");
  });

  it("treats copies without a timestamp (older Worker versions) as stale", () => {
    expect(freshness(Number.NaN, t0, policy)).toBe("stale");
  });

  it("gives pages a long stale window and uploads none", () => {
    expect(edgeCachePolicy("GET", site("/"), headers())).toEqual({
      ttl: PAGE_TTL,
      stale: PAGE_STALE,
      scope: "shared",
    });
    expect(edgeCachePolicy("GET", site("/scrims/m1"), headers())?.scope).toBe("anonymous");
    expect(edgeCachePolicy("GET", site("/api/files/a/b.webp"), headers())).toMatchObject({
      stale: 0,
      scope: "public",
    });
  });
});

describe("copies across deploys (DECISIONS M79)", () => {
  const policy = { ttl: 60, stale: 3600 };
  const t0 = Date.UTC(2026, 11, 1, 12, 0, 0);

  it("keys copies without the build, so a deploy doesn't empty the cache", () => {
    expect(edgeCacheKey(site("/faq"), headers())).toBe("https://capitalesports.in/faq");
  });

  it("serves another build's copy as stale (refreshed in the background), never as fresh", () => {
    expect(copyFreshness(t0, "buildA", "buildA", t0 + 1_000, policy)).toBe("fresh");
    expect(copyFreshness(t0, "buildA", "buildB", t0 + 1_000, policy)).toBe("stale");
    expect(copyFreshness(t0, null, "buildB", t0 + 1_000, policy)).toBe("stale");
    expect(copyFreshness(t0, "buildA", "buildB", t0 + 3_661_000, policy)).toBe("expired");
  });
});

describe("cache keys can't be busted by tracking or junk query strings", () => {
  it("drops click/campaign ids and sorts the rest", () => {
    expect(
      edgeCacheKey(site("/scrims?utm_source=ig&game=bgmi&fbclid=x&date=today"), headers()),
    ).toBe("https://capitalesports.in/scrims?date=today&game=bgmi");
    expect(edgeCacheKey(site("/?gclid=1&utm_campaign=a"), headers())).toBe(
      "https://capitalesports.in/",
    );
  });

  it("ignores every query on text pages, except the RSC hash", () => {
    const policy = edgeCachePolicy("GET", site("/rules"), headers())!;
    expect(policy.ignoreQuery).toBe(true);
    expect(edgeCacheKey(site("/rules?x=123&r=abc"), headers(), policy)).toBe(
      "https://capitalesports.in/rules",
    );
    expect(edgeCacheKey(site("/rules?_rsc=1a2b&x=1"), headers({ rsc: "1" }), policy)).toBe(
      "https://capitalesports.in/rules?_rsc=1a2b&__edge_rsc=1",
    );
    // Pages whose query matters keep it.
    expect(edgeCachePolicy("GET", site("/scrims"), headers())?.ignoreQuery).toBeUndefined();
  });
});

describe("R2 page snapshots", () => {
  it("are kept for full documents only, under their own prefix", () => {
    const doc = edgeCacheKey(site("/scrims?game=bgmi"), headers());
    expect(snapshotKey(doc)).toBe(`${SNAPSHOT_PREFIX}${encodeURIComponent("/scrims?game=bgmi")}`);
    expect(snapshotKey(edgeCacheKey(site("/scrims?_rsc=x"), headers({ rsc: "1" })))).toBeNull();
    expect(snapshotKey(edgeCacheKey(site("/"), headers()))).toBe(`${SNAPSHOT_PREFIX}%2F`);
  });
});
