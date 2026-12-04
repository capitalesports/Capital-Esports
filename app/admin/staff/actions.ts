"use server";

import { revalidatePath } from "next/cache";
import { runAction } from "@/server/action";
import { requireOwner } from "@/server/auth/guards";
import {
  removeStaffAccess,
  saveStaffAccess,
  searchStaffCandidates,
} from "@/server/services/staff-access";

/** Staff access (DECISIONS M82): owners only. */

export async function searchStaffCandidatesAction(input: { query: string }) {
  return runAction(async () => searchStaffCandidates(await requireOwner(), input));
}

export async function saveStaffAccessAction(input: {
  userId: string;
  permissions: Record<string, "view" | "edit">;
  expiresAt?: string;
}) {
  return runAction(async () => {
    const r = await saveStaffAccess(await requireOwner(), input);
    revalidatePath("/admin/staff");
    return r;
  }, "Staff access saved");
}

export async function removeStaffAccessAction(input: { userId: string }) {
  return runAction(async () => {
    await removeStaffAccess(await requireOwner(), input);
    revalidatePath("/admin/staff");
  }, "Access removed");
}
