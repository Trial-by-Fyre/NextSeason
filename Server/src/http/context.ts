// Per-request context (Phase 2 §2.2). The main write context and the journal
// flags are captured once at the start of the request and carried through
// everything it does, including waitUntil work (F2).

import type { Flags } from "../config";
import type { WriteContext } from "../db/guarded";
import type { Env } from "../env";
import type { Services } from "../services";

export interface AuthContext {
  installationId: string;
  generation: number;
  status: string;
  class: string | null;
  verifier: string;
  lastContactAt: number;
  appTransactionId: string | null;
}

export interface RequestContext {
  env: Env;
  request: Request;
  /** Main fence, DB clock start and deadline, captured first. */
  ctx: WriteContext;
  /** Journal fence captured with the context; every journal write uses it. */
  journalFence: string;
  flags: Flags;
  services: Services;
  deps: { db: D1Database; journal: D1Database };
  /** DB-clock time at context start (ms). */
  now: number;
  ip: string;
  waitUntil: (promise: Promise<unknown>) => void;
  auth?: AuthContext;
  /** Raw body bytes (already length-checked). */
  bodyText?: string;
}

export function requireAuth(rc: RequestContext): AuthContext {
  if (!rc.auth) throw new Error("route requires authentication");
  return rc.auth;
}
