import type { Metadata } from "next";
import { PageHeader } from "@/components/common/page-header";
import { StaffAccessManager } from "@/components/admin/staff-access-manager";
import { requireOwnerPage } from "@/server/auth/guards";
import { toActor } from "@/server/auth/session";
import { listStaff } from "@/server/services/staff-access";
import { formatIST, utcToIstInput } from "@/lib/time";

export const metadata: Metadata = { title: "Staff access" };

/** Owner only (DECISIONS M82): who else may use the admin panel, and for what. */
export default async function StaffAccessPage() {
  const user = await requireOwnerPage("/admin/staff");
  const staff = await listStaff(toActor(user));
  return (
    <>
      <PageHeader
        title="Staff access"
        description="Give a player account access to chosen admin sections: view only, or view and edit. Removing access works at once."
      />
      <StaffAccessManager
        staff={staff.map((s) => ({
          userId: s.userId,
          name: s.displayName ?? "Player",
          email: s.email,
          permissions: s.permissions,
          summary: s.summary,
          active: s.active,
          expiresAt: s.expiresAt ? utcToIstInput(s.expiresAt) : "",
          expiresLabel: s.expiresAt ? formatIST(s.expiresAt) : null,
          lastSeen: s.lastSeenAt ? formatIST(s.lastSeenAt) : null,
          grantedBy: s.grantedBy,
        }))}
      />
    </>
  );
}
