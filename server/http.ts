import "server-only";
import { NextResponse } from "next/server";
import { errorBody } from "./http-core";

// Framework-free versions live in ./http-core (also used by the Worker lanes, DECISIONS M80).
export { assertSameOrigin, clientIp } from "./http-core";

/** Convert a thrown error into a JSON response; unexpected errors become a generic 500. */
export function errorResponse(e: unknown): NextResponse {
  const { status, body } = errorBody(e);
  return NextResponse.json(body, { status });
}
