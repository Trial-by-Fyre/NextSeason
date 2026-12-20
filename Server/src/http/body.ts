// JSON body parsing (Phase 2 §2.2): unknown fields are ignored; wrong types
// are the handler's to reject with 400.

import type { RequestContext } from "./context";
import { ApiError } from "./errors";

export function parseJson(rc: RequestContext): Record<string, unknown> {
  try {
    const value = JSON.parse(rc.bodyText ?? "") as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch {
    throw new ApiError(400, "bad_request");
  }
}
