import { beforeEach, describe, expect, it } from "vitest";
import { analyticsSummary, recordPageView, visitorId } from "@/server/services/analytics";
import { createUser, resetDb, testDb } from "../helpers/db";

beforeEach(async () => {
  await resetDb();
});

const A = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed";
const B = "6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b";
// 10:00 IST (04:30 UTC) and 23:30 IST on the same IST day.
const day1 = new Date("2026-11-28T04:30:00Z");
const day1Late = new Date("2026-11-28T18:00:00Z"); // 23:30 IST, still the same IST day

async function summary() {
  const admin = await createUser({ role: "ADMIN" });
  return analyticsSummary({ id: admin.id, role: "ADMIN" });
}

describe("visitors, each person once a day (admin dashboard)", () => {
  it("accepts only UUID browser ids", () => {
    expect(visitorId(A.toUpperCase())).toBe(A);
    for (const junk of [null, undefined, 42, "", "not-a-uuid", `${A}x`, "<script>"]) {
      expect(visitorId(junk)).toBeNull();
    }
  });

  it("counts one person once a day however often they refresh, and again on another day", async () => {
    const recent = new Date(Date.now() - 2 * 3600_000);
    for (let i = 0; i < 5; i++) await recordPageView("/", A, recent); // refreshes
    await recordPageView("/scrims", A, recent);
    await recordPageView("/", B, recent);
    const s = await summary();
    expect(s.views).toBe(2); // A and B
    expect(s.topPaths).toEqual([
      { path: "/", count: 2 },
      { path: "/scrims", count: 1 },
    ]);

    // Same IST day boundary check: 10:00 and 23:30 IST on one day are one visit.
    await recordPageView("/faq", B, day1);
    await recordPageView("/faq", B, day1Late);
    const rows = await testDb().analyticsEvent.count({ where: { name: "DAILY_VISIT" } });
    expect(rows).toBe(3); // A today, B today, B on day 1
  });

  it("stores no raw browser id, and skips views without one", async () => {
    await recordPageView("/", A);
    await recordPageView("/", null);
    const rows = await testDb().analyticsEvent.findMany({ select: { userId: true, path: true } });
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.userId).toMatch(/^[vp]:[0-9a-f]{32}$/);
      expect(r.userId).not.toContain(A.slice(0, 8));
    }
  });

  it("is admin only", async () => {
    const mod = await createUser({ role: "MODERATOR" });
    await expect(analyticsSummary({ id: mod.id, role: "MODERATOR" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
});
