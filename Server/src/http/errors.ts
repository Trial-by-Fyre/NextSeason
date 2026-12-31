// Error model (spec §3.3, Phase 2 §2.5). Clients act on the code only.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

export function errorResponse(error: ApiError): Response {
  const retryAfter = typeof error.extra.retryAfter === "number" ? error.extra.retryAfter : undefined;
  return json(
    error.status,
    { error: error.code, ...error.extra },
    retryAfter !== undefined ? { "retry-after": String(retryAfter) } : {},
  );
}

export const badRequest = (detail?: string) => new ApiError(400, "bad_request", detail ? { detail } : {});
export const unavailable = () => new ApiError(503, "temporarily_unavailable", { retryAfter: 30 });
export const subjectBusy = () => new ApiError(409, "subject_busy", { retryAfter: 60 });
export const rateLimited = (retryAfter: number) => new ApiError(429, "rate_limited", { retryAfter });

/** A guard that failed because of a restore fence or the writer deadline is
 *  never the client's fault: back off and retry. */
export function guardError(reason: "fenced" | "expired" | "installation_changed"): ApiError {
  if (reason === "installation_changed") return new ApiError(409, "installation_changed", { retryAfter: 1 });
  return unavailable();
}
