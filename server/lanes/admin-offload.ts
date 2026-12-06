import "server-only";
import { AppError, type ErrorCode } from "@/server/errors";

/**
 * Heavy admin operations (declaring a bracket winner: results, points, the next round,
 * notifications) run in their own Worker invocation through SELF, so they get their own Free-plan
 * CPU budget instead of sharing the server action's (DECISIONS M86). worker.ts installs the hook;
 * without it (local dev, tests) the operation runs in-process.
 */
export const ADMIN_OFFLOAD = "__capitalAdminOffload";

export type OffloadReply =
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: { code: ErrorCode; message: string; fieldErrors?: Record<string, string[]> };
    };

type Hook = (name: string, body: unknown) => Promise<unknown>;

export async function runOffloaded<T>(
  name: string,
  body: unknown,
  local: () => Promise<T>,
): Promise<T> {
  const hook = (globalThis as { [ADMIN_OFFLOAD]?: Hook })[ADMIN_OFFLOAD];
  if (!hook) return local();
  const reply = (await hook(name, body)) as OffloadReply;
  if (!reply.ok) throw new AppError(reply.error.code, reply.error.message, reply.error.fieldErrors);
  return reply.result as T;
}

/** The internal lane's answer for an operation: AppErrors travel back as data, others throw. */
export async function offloadReply(run: () => Promise<unknown>): Promise<OffloadReply> {
  try {
    return { ok: true, result: await run() };
  } catch (e) {
    if (e instanceof AppError)
      return { ok: false, error: { code: e.code, message: e.message, fieldErrors: e.fieldErrors } };
    throw e;
  }
}
