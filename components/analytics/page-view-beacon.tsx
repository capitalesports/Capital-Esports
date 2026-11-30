"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { afterLoad } from "@/components/common/after-load";

const VISITOR_KEY = "ce_vid";

/**
 * A random id for this browser, kept in localStorage (not a cookie, not linked to an account), so
 * the admin dashboard counts each person once a day. Null where storage is blocked.
 */
function visitorId(): string | null {
  try {
    let id = localStorage.getItem(VISITOR_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(VISITOR_KEY, id);
    }
    return id;
  } catch {
    return null;
  }
}

function send(path: string) {
  const body = JSON.stringify({ path, v: visitorId() });
  if (navigator.sendBeacon)
    navigator.sendBeacon("/api/analytics", new Blob([body], { type: "application/json" }));
  else
    void fetch("/api/analytics", {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json" },
      keepalive: true,
    });
}

/**
 * Sends a cookie-less page-view beacon on every route change (first-party analytics). It waits until
 * the page has loaded and settled so it never competes with the first paint, and flushes immediately
 * if the tab is hidden or closed before then.
 */
export function PageViewBeacon() {
  const pathname = usePathname();
  useEffect(() => {
    if (!pathname) return;
    let sent = false;
    const flush = () => {
      if (sent) return;
      sent = true;
      send(pathname);
    };
    const onHide = () => document.visibilityState === "hidden" && flush();
    document.addEventListener("visibilitychange", onHide);
    const cancel = afterLoad(flush, { delayMs: 2000 });
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [pathname]);
  return null;
}
