import { signupStart } from "@/server/lanes/auth";

/** Sign up with username, email, date of birth and password: emails a code (DECISIONS M38). Logic in server/lanes/auth.ts (shared with the Worker lane, DECISIONS M80). */
export function POST(request: Request) {
  return signupStart(request);
}
