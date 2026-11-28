import { describe, expect, it } from "vitest";
import {
  CONTENT_TTL,
  edgeCacheKey,
  edgeCacheTtl,
  ICON_TTL,
  IMAGE_TTL,
  isStorableResponse,
  PAGE_TTL,
  UPLOAD_TTL,
} from "@/lib/edge-cache";

const site = (path: string) => new URL(path, "https://capitalesports.in");
const headers = (h: Record<string, string> = {}) => new Headers(h);
const ttl = (path: string, h: Record<string, string> = {}, method = "GET") =>
  edgeCacheTtl(method, site(path), headers(h));

describe("edgeCacheTtl", () => {
  it("shares public pages with logged-out visitors only", () => {
    for (const path of [
      "/",
      "/scrims",
      "/scrims/clx123abc",
      "/tournament",
      "/tournament/free-fire",
      "/tournament/bgmi/past",
      "/leaderboard",
      "/leaderboard/valorant",
      "/leaderboard/bgmi/seasons/s1",
      "/games",
      "/games/free-fire",
      "/players/u1",
      "/teams/t1",
    ]) {
      expect(ttl(path), path).toBe(PAGE_TTL);
      expect(ttl(path, { cookie: "session=abc.def.ghi" }), path).toBe(0);
      expect(ttl(path, { cookie: "theme=x; ce_ref=CODE1" }), path).toBe(0);
    }
    expect(ttl("/scrims?game=bgmi", { cookie: "other=1" })).toBe(PAGE_TTL);
    expect(ttl("/faq")).toBe(CONTENT_TTL);
  });

  it("never caches private pages, auth, admin, APIs, payments or referral links", () => {
    for (const path of [
      "/admin",
      "/admin/matches",
      "/dashboard",
      "/profile",
      "/notifications",
      "/refer",
      "/teams",
      "/login",
      "/signup",
      "/search",
      "/payments/return",
      "/r/CODE1",
      "/api/health",
      "/api/keep-alive",
      "/api/matches/m1/room",
      "/api/auth/session",
      "/api/cron/match-status",
    ]) {
      expect(ttl(path), path).toBe(0);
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
        h({ "content-type": "text/html; charset=utf-8", "cache-control": "private, no-cache, no-store" }),
      ),
    ).toBe(true);
    expect(isStorableResponse(200, h({ "content-type": "text/x-component" }))).toBe(true);
    expect(isStorableResponse(200, h({ "content-type": "image/png", "cache-control": "public" }))).toBe(true);
  });

  it("refuses errors, redirects, cookies and private non-page responses", () => {
    expect(isStorableResponse(404, h({ "content-type": "text/html" }))).toBe(false);
    expect(isStorableResponse(307, h({}))).toBe(false);
    expect(isStorableResponse(200, h({ "content-type": "text/html", "set-cookie": "a=b" }))).toBe(false);
    expect(
      isStorableResponse(200, h({ "content-type": "application/json", "cache-control": "private, no-store" })),
    ).toBe(false);
  });
});
