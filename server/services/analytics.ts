import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { assertAdmin, type Actor } from "@/lib/roles";
import { istDayKey } from "@/lib/time";

/** Funnel steps, recorded once per user. */
export const FUNNEL = ["LOGIN", "PROFILE_COMPLETE", "FIRST_REGISTRATION"] as const;
export type FunnelStep = (typeof FUNNEL)[number];

/** Record a funnel step the first time a user reaches it. Never throws. */
export async function trackOnce(name: FunnelStep, userId: string) {
  try {
    await db.analyticsEvent.create({ data: { name, userId } });
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"))
      console.error("analytics", e);
  }
}

/** Only first-party page paths, without query strings; admin pages are not tracked. */
export function normalisePath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//") || raw.length > 200)
    return null;
  const path = raw.split(/[?#]/)[0]!;
  if (path.startsWith("/admin") || path.startsWith("/api")) return null;
  return path;
}

/**
 * Visitors are counted once per IST day: the beacon sends a random browser id (a UUID kept in
 * localStorage, no cookie, not linked to an account) and each visit is stored under a SHA-256 key of
 * that id and the day. The (name, userId) unique index keeps one row per key, so refreshing or coming
 * back later the same day adds nothing. Keys are prefixed ("v:", "p:") and never match a real user id.
 */
export const DAILY_VISIT = "DAILY_VISIT";
export const DAILY_PAGE_VIEW = "DAILY_PAGE_VIEW";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex").slice(0, 32);
}

/** The beacon's browser id, or null when missing or not a UUID. */
export function visitorId(raw: unknown): string | null {
  return typeof raw === "string" && UUID.test(raw) ? raw.toLowerCase() : null;
}

/** Records one visitor-day and one visitor-day for this page; repeats the same IST day are ignored. */
export async function recordPageView(path: string, visitor: string | null, now = new Date()) {
  if (!visitor) return; // Storage blocked: no id to count by.
  const day = istDayKey(now);
  const [visitKey, pageKey] = await Promise.all([
    sha256Hex(`${visitor}|${day}`),
    sha256Hex(`${visitor}|${day}|${path}`),
  ]);
  await db.analyticsEvent.createMany({
    data: [
      { name: DAILY_VISIT, userId: `v:${visitKey}`, createdAt: now },
      { name: DAILY_PAGE_VIEW, userId: `p:${pageKey}`, path, createdAt: now },
    ],
    skipDuplicates: true,
  });
}

export async function analyticsSummary(actor: Actor | null, days = 7) {
  assertAdmin(actor);
  const since = new Date(Date.now() - days * 86400_000);
  const [views, topPaths, funnel] = await Promise.all([
    // Each person once per day (a visitor on 3 different days counts 3).
    db.analyticsEvent.count({ where: { name: DAILY_VISIT, createdAt: { gte: since } } }),
    db.analyticsEvent.groupBy({
      by: ["path"],
      where: { name: DAILY_PAGE_VIEW, createdAt: { gte: since } },
      _count: { _all: true },
      orderBy: { _count: { path: "desc" } },
      take: 8,
    }),
    Promise.all(
      FUNNEL.map(async (name) => ({
        name,
        users: await db.analyticsEvent.count({ where: { name, createdAt: { gte: since } } }),
      })),
    ),
  ]);
  return {
    views,
    topPaths: topPaths.map((p) => ({ path: p.path ?? "", count: p._count._all })),
    funnel,
  };
}
