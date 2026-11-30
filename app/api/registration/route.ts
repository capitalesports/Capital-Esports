import { registrationLane } from "@/server/lanes/registration";

/** Registration, waitlist, roster answers and cancelling (logic in server/lanes/registration.ts). */
export function POST(request: Request) {
  return registrationLane(request);
}
