import { emailLoginRequest } from "@/server/lanes/auth";

/** Email a login code to a verified email (same answer whether or not the email has an account). Logic in server/lanes/auth.ts (shared with the Worker lane, DECISIONS M80). */
export function POST(request: Request) {
  return emailLoginRequest(request);
}
