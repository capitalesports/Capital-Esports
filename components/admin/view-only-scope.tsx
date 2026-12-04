"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { Eye } from "lucide-react";

/**
 * Admin sections a staff member may only view (DECISIONS M82): a banner, and every control that
 * could change something is disabled, while links and search/filter forms (GET) keep working;
 * "New…" and "Edit" links are hidden. This is only the interface: every action is refused on the
 * server for them anyway. Owners and moderators (`sections` null) see no change.
 */
export function ViewOnlyScope({
  sections,
  children,
}: {
  sections: { href: string; edit: boolean }[] | null;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const ref = useRef<HTMLDivElement>(null);
  const section = sections?.find((s) => pathname === s.href || pathname.startsWith(`${s.href}/`));
  const viewOnly = !!sections && (!section || !section.edit) && pathname !== "/admin";

  useEffect(() => {
    const root = ref.current;
    if (!viewOnly || !root) return;
    const lock = () => {
      for (const el of root.querySelectorAll<HTMLElement>("button, input, select, textarea")) {
        if (el.closest('form[method="get" i], [data-view-only-allowed]')) continue;
        if (!(el as HTMLButtonElement).disabled) {
          (el as HTMLButtonElement).disabled = true;
          el.setAttribute("aria-disabled", "true");
          el.title = "View only";
        }
      }
      for (const a of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
        if (/\/(new|edit)\/?$/.test(new URL(a.href, location.href).pathname)) a.hidden = true;
      }
    };
    lock();
    const observer = new MutationObserver(lock);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
    return () => observer.disconnect();
  }, [viewOnly, pathname]);

  return (
    <div ref={ref} data-view-only={viewOnly ? "" : undefined}>
      {viewOnly ? (
        <p
          role="status"
          className="border-border bg-surface text-muted-foreground mb-4 flex items-center gap-2 rounded-md border px-3 py-2 text-sm"
        >
          <Eye className="text-gold size-4" aria-hidden />
          View only: you can look around here but not change anything.
        </p>
      ) : null}
      {children}
    </div>
  );
}
