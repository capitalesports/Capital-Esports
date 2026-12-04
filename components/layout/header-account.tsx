"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { BellIcon } from "lucide-react";
import { IntentLink as Link } from "@/components/common/intent-link";
import { Button } from "@/components/ui/button";
import { NotifyPromptLoader } from "@/components/pwa/notify-prompt-loader";
import { ME_CHANGED_EVENT, type MeResponse } from "@/lib/me";
import { UserMenu } from "./user-menu";

type Me = MeResponse["user"];

/** Marks the visitor's own row in leaderboard tables rendered for everyone (StandingsTable). */
function highlightOwnRows(userId: string | null) {
  for (const el of document.querySelectorAll<HTMLElement>("[data-standing-user]")) {
    el.classList.toggle("bg-gold/10", !!userId && el.dataset.standingUser === userId);
  }
}

/** Who is here, or undefined when /api/me could not be reached. */
async function fetchMe(): Promise<MeResponse | undefined> {
  try {
    const res = await fetch("/api/me", { cache: "no-store", credentials: "same-origin" });
    return res.ok ? ((await res.json()) as MeResponse) : undefined;
  } catch {
    return undefined; // Offline or the Worker is busy: keep what is shown.
  }
}

/**
 * The account side of the navbar. Pages are served from the edge cache and are the same for every
 * visitor, so the server always renders the logged-out buttons and the browser asks /api/me who is
 * here: on load, after every navigation, and after login/logout/actions (ME_CHANGED_EVENT). If the
 * request fails the logged-out buttons simply stay.
 */
export function HeaderAccount() {
  const pathname = usePathname();
  const [me, setMe] = useState<Me>(null);
  const [vapid, setVapid] = useState<string | null>(null);
  // Bumped by ME_CHANGED_EVENT to reload after login/logout/actions.
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const onChange = () => setVersion((v) => v + 1);
    window.addEventListener(ME_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(ME_CHANGED_EVENT, onChange);
  }, []);

  useEffect(() => {
    let current = true;
    void fetchMe().then((body) => {
      if (!current || !body) return;
      setMe(body.user);
      setVapid(body.vapidPublicKey);
      highlightOwnRows(body.user?.id ?? null);
    });
    return () => {
      current = false;
    };
  }, [pathname, version]);

  if (!me) {
    return (
      <>
        <Button asChild variant="outline" className="hidden sm:inline-flex">
          <Link href="/login">Login</Link>
        </Button>
        <Button asChild variant="gold-outline">
          <Link href="/signup?returnTo=%2Fdashboard">Get Started</Link>
        </Button>
      </>
    );
  }

  return (
    <>
      <Button asChild variant="ghost" size="icon" className="relative">
        <Link
          href="/notifications"
          aria-label={me.unread ? `Notifications, ${me.unread} unread` : "Notifications"}
        >
          <BellIcon aria-hidden />
          {me.unread ? (
            <span
              aria-hidden
              data-unread-dot
              className="bg-destructive ring-background absolute top-2.5 right-2.5 size-2 rounded-full ring-2"
            />
          ) : null}
        </Link>
      </Button>
      <UserMenu
        name={me.displayName ?? "Player"}
        avatarUrl={me.avatarUrl}
        role={me.role}
        staff={me.staff}
      />
      {!me.pushOptIn ? <NotifyPromptLoader vapidPublicKey={vapid} /> : null}
    </>
  );
}
