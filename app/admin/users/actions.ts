"use server";

import { revalidatePath } from "next/cache";
import { runAction } from "@/server/action";
import { requireAdmin, requireOwner } from "@/server/auth/guards";
import { getCurrentUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { AppError } from "@/server/errors";
import type { Actor } from "@/lib/roles";
import {
  banUser,
  mergeUsers,
  resetGameProfile,
  setUserDateOfBirth,
  setUserRole,
  unbanUser,
} from "@/server/services/admin-users";

/**
 * Users-section write (DECISIONS M82). Staff with Users edit may act on player accounts only:
 * owners and moderators can't be banned or changed by anyone but an owner.
 */
async function usersWriter(targetUserId: unknown): Promise<Actor> {
  const actor = await requireAdmin("users");
  const caller = await getCurrentUser();
  if (caller?.staffPermissions && typeof targetUserId === "string") {
    const target = await db.user.findUnique({
      where: { id: targetUserId },
      select: { role: true },
    });
    if (target && target.role !== "PLAYER") {
      throw new AppError(
        "FORBIDDEN",
        "Only the site owner can change owner or moderator accounts.",
      );
    }
  }
  return actor;
}

function refresh(userId: string) {
  revalidatePath("/admin/users");
  revalidatePath(`/admin/users/${userId}`);
}

export async function banUserAction(input: { userId: string; reason: string; until?: string }) {
  return runAction(async () => {
    await banUser(await usersWriter(input?.userId), input);
    refresh(input.userId);
  }, "User banned");
}

export async function unbanUserAction(input: { userId: string }) {
  return runAction(async () => {
    await unbanUser(await usersWriter(input?.userId), input);
    refresh(input.userId);
  }, "User unbanned");
}

export async function resetGameProfileAction(input: { userId: string; game: string }) {
  return runAction(async () => {
    await resetGameProfile(await usersWriter(input?.userId), input);
    refresh(input.userId);
  }, "Game profile reset");
}

export async function setUserDateOfBirthAction(input: { userId: string; dateOfBirth: string }) {
  return runAction(async () => {
    await setUserDateOfBirth(await usersWriter(input?.userId), input);
    refresh(input.userId);
  }, "Date of birth updated");
}

export async function setUserRoleAction(input: { userId: string; role: string }) {
  return runAction(async () => {
    await setUserRole(await requireOwner(), input);
    refresh(input.userId);
  }, "Role updated");
}

export async function mergeUsersAction(input: { primaryId: string; duplicateId: string }) {
  return runAction(async () => {
    const moved = await mergeUsers(await requireOwner(), input);
    refresh(input.primaryId);
    refresh(input.duplicateId);
    return moved;
  }, "Accounts merged");
}
