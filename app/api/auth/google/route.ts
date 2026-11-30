import { googleLogin } from "@/server/lanes/auth";

/** "Continue with Google" (DECISIONS M29, M31). Logic in server/lanes/auth.ts (shared with the Worker lane, DECISIONS M80). */
export function POST(request: Request) {
  return googleLogin(request);
}
