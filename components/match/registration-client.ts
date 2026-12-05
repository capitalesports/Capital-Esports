/**
 * Browser side of POST /api/registration (server/lanes/registration.ts): same names, inputs and
 * results as the old server actions, so `useAction` works unchanged. A JSON route instead of a
 * server action lets the Worker answer it without Next.js (DECISIONS M80). Unlike a server action it
 * doesn't refresh the page itself: callers call `router.refresh()` after a success.
 */

type Result<T> =
  | { ok: true; data: T; message?: string }
  | { ok: false; code: string; error: string; fieldErrors?: Record<string, string[]> };

async function post<T>(op: string, input: unknown): Promise<Result<T>> {
  try {
    const res = await fetch("/api/registration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op, input }),
    });
    return (await res.json()) as Result<T>;
  } catch {
    // Offline, or a Cloudflare error page instead of JSON.
    return {
      ok: false,
      code: "INTERNAL",
      error: "The server is busy right now. Please try again in a moment.",
    };
  }
}

export interface RegisterInput {
  matchId: string;
  teamId?: string;
  memberIds?: string[];
  teamName?: string;
  players?: { gameId: string; ign?: string }[];
  substitutes?: { gameId: string; ign?: string }[];
}

export const registerAction = (input: RegisterInput) =>
  post<{ status: "CONFIRMED" | "WAITLISTED" | "PENDING_PAYMENT"; [key: string]: unknown }>(
    "register",
    input,
  );

export const respondToRosterAction = (input: { matchId: string; accept: boolean }) =>
  post<unknown>("respond", input);

export const cancelRegistrationAction = (input: { matchId: string }) =>
  post<undefined>("cancel", input);

export const leaveRosterAction = (input: { matchId: string }) => post<undefined>("leave", input);

/** The captain's substitutes (DECISIONS M84): replaces them all; empty removes them. */
export const setSubstitutesAction = (input: {
  matchId: string;
  substitutes: { gameId: string; ign?: string }[];
}) => post<{ substitutes: { ign: string; gameId: string }[] }>("substitutes", input);

/**
 * The page refresh a server action used to do by itself (revalidatePath): after a success, reload
 * the current route's server data.
 */
export function withRefresh<A extends unknown[], R extends { ok: boolean }>(
  action: (...args: A) => Promise<R>,
  router: { refresh(): void },
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    const result = await action(...args);
    if (result.ok) router.refresh();
    return result;
  };
}
