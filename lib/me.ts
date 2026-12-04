/** GET /api/me: the logged-in visitor for the site header (pages themselves are cached). */
export interface MeResponse {
  user: {
    id: string;
    displayName: string | null;
    avatarUrl: string | null;
    role: "PLAYER" | "MODERATOR" | "ADMIN";
    unread: number;
    pushOptIn: boolean;
    /** A player account the owner gave admin-panel access (DECISIONS M82). */
    staff: boolean;
  } | null;
  vapidPublicKey: string | null;
}

/**
 * Window event that makes the header reload /api/me: fired after login/logout and after any action
 * (useAction), so the account menu and unread dot follow what the visitor just did.
 */
export const ME_CHANGED_EVENT = "capital:me-changed";

/** Ask the header to reload /api/me (no-op on the server). */
export function notifyMeChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(ME_CHANGED_EVENT));
}
