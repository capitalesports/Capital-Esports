import { NextResponse } from "next/server";
import { checkCronAuth } from "@/server/cron";
import { runPaymentExpiryJob } from "@/server/jobs/payment-jobs";
import { expireManualPayments } from "@/server/services/manual-payments";

export const maxDuration = 60;

/**
 * Cron (wrangler.jsonc triggers): free slots held by unpaid registrations, and manual UPI entries
 * whose proof never came in time (M54). Page views also run both through the status catch-up.
 */
export async function GET(request: Request) {
  const denied = checkCronAuth(request);
  if (denied) return denied;
  const now = new Date();
  const gateway = await runPaymentExpiryJob(now);
  const manual = await expireManualPayments(now);
  return NextResponse.json({ ok: true, ...gateway, manual });
}
