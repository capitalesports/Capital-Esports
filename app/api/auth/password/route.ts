import { passwordLogin } from "@/server/lanes/auth";

/** Email + password login for staff and players (DECISIONS M18, M38). Logic in server/lanes/auth.ts (shared with the Worker lane, DECISIONS M80). */
export function POST(request: Request) {
  return passwordLogin(request);
}
