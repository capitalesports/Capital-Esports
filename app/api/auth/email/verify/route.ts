import { emailLoginVerify } from "@/server/lanes/auth";

/** Exchange an emailed login code for our session cookie. Logic in server/lanes/auth.ts (shared with the Worker lane, DECISIONS M80). */
export function POST(request: Request) {
  return emailLoginVerify(request);
}
