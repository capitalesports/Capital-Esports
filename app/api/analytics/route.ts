import { NextResponse } from "next/server";
import { clientIp } from "@/server/http";
import { consumeRateLimit } from "@/server/rate-limit";
import { normalisePath, recordPageView, visitorId } from "@/server/services/analytics";

/**
 * First-party page-view beacon. Stores the path, the day and a hash of the browser's random
 * visitor id, so each person counts once per day: no IP, no user, no cookies. The IP is used
 * transiently for a rate limit key only.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { path?: unknown; v?: unknown } | null;
  const path = normalisePath(body?.path);
  if (!path) return new NextResponse(null, { status: 204 });
  const { allowed } = await consumeRateLimit(`pv:${clientIp(request.headers)}`, 120, 60);
  if (allowed) await recordPageView(path, visitorId(body?.v));
  return new NextResponse(null, { status: 204 });
}
