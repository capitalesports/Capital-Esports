import { signupVerify } from "@/server/lanes/auth";

/** Finish an email + password sign-up with the emailed code and log in. Logic in server/lanes/auth.ts (shared with the Worker lane, DECISIONS M80). */
export function POST(request: Request) {
  return signupVerify(request);
}
