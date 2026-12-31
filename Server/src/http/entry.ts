// HTTP entry (Phase 2 §2.1–2.2): explicit route table, entry checks in the
// documented order, error mapping, and the after-response contact update.

import { getFlags, schemaCompatible, type Flags } from "../config";
import { incrementMany, perIpAllowed, type CounterSpec } from "../counters";
import { openContext } from "../db/guarded";
import type { Env } from "../env";
import { readJournalFlagsUncached } from "../journal";
import { errorCode, log } from "../log";
import { flushUsage } from "../ops";
import type { Services } from "../services";
import { authenticate, DELETABLE_STATUSES } from "./auth";
import type { RequestContext } from "./context";
import { contactUpdate } from "../identity/contact";
import { ApiError, errorResponse, json, rateLimited } from "./errors";
import { handleChallenge } from "../identity/challenges";
import { handleRegister } from "../identity/register";
import { handleProvisional } from "../identity/provisional";
import { handleUpgrade } from "../identity/upgrade";
import { handleRotate } from "../identity/rotate";
import { handleDelete } from "../identity/delete";
import { handleCurrent } from "../current";
import { handleWatchlist } from "../watchlist";
import { handleTokenDelete, handleTokenPut } from "../apns-token";
import { handleEvidence } from "../entitlements/evidence";
import { handleClaim } from "../entitlements/claim";
import { handleNotification } from "../entitlements/notifications";

const KiB = 1024;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Handler = (rc: RequestContext) => Promise<Response>;

interface Route {
  method: string;
  path: string;
  handler: Handler;
  /** none: unauthenticated; live: active/provisional; deletable: F11 set;
   *  self: the handler authenticates (challenges with purpose upgrade). */
  auth: "none" | "live" | "deletable" | "self";
  bodyLimit: number;
  flag?: "registration" | "provisional";
  global?: (flags: Flags) => CounterSpec;
  perInstallation?: { name: string; windowMs: number; limit: number };
  notification?: boolean;
}

export const ROUTES: Route[] = [
  { method: "POST", path: "/v1/challenges", handler: handleChallenge, auth: "self", bodyLimit: 1 * KiB },
  {
    method: "POST", path: "/v1/installations", handler: handleRegister, auth: "none", bodyLimit: 16 * KiB,
    flag: "registration", global: () => ({ name: "registrations", windowMs: HOUR, limit: 200 }),
  },
  {
    method: "POST", path: "/v1/installations/provisional", handler: handleProvisional, auth: "none",
    bodyLimit: 2 * KiB, flag: "provisional",
    global: () => ({ name: "provisional_registrations", windowMs: HOUR, limit: 20 }),
  },
  {
    method: "POST", path: "/v1/installations/current/upgrade", handler: handleUpgrade, auth: "live",
    bodyLimit: 16 * KiB, flag: "registration", perInstallation: { name: "upgrade", windowMs: HOUR, limit: 10 },
  },
  {
    method: "GET", path: "/v1/installations/current", handler: handleCurrent, auth: "live", bodyLimit: 0,
    perInstallation: { name: "current", windowMs: HOUR, limit: 240 },
  },
  {
    method: "DELETE", path: "/v1/installations/current", handler: handleDelete, auth: "deletable", bodyLimit: 0,
    perInstallation: { name: "delete", windowMs: HOUR, limit: 30 },
  },
  {
    method: "POST", path: "/v1/credentials/rotate", handler: handleRotate, auth: "live", bodyLimit: 1 * KiB,
    perInstallation: { name: "rotate", windowMs: HOUR, limit: 20 },
  },
  {
    method: "PUT", path: "/v1/watchlist", handler: handleWatchlist, auth: "live", bodyLimit: 128 * KiB,
    perInstallation: { name: "watchlist", windowMs: HOUR, limit: 60 },
  },
  {
    method: "PUT", path: "/v1/apns-token", handler: handleTokenPut, auth: "live", bodyLimit: 1 * KiB,
    perInstallation: { name: "token", windowMs: HOUR, limit: 60 },
  },
  {
    method: "DELETE", path: "/v1/apns-token", handler: handleTokenDelete, auth: "live", bodyLimit: 0,
    perInstallation: { name: "token", windowMs: HOUR, limit: 60 },
  },
  {
    method: "POST", path: "/v1/entitlements/evidence", handler: handleEvidence, auth: "live", bodyLimit: 96 * KiB,
    perInstallation: { name: "evidence", windowMs: HOUR, limit: 20 },
    global: () => ({ name: "evidence", windowMs: HOUR, limit: 600 }),
  },
  {
    method: "POST", path: "/v1/entitlements/complimentary-claim", handler: handleClaim, auth: "live",
    bodyLimit: 20 * KiB, perInstallation: { name: "claim", windowMs: DAY, limit: 3 },
    global: () => ({ name: "claims", windowMs: DAY, limit: 20 }),
  },
  {
    method: "POST", path: "/v1/reconcile", auth: "live", bodyLimit: 64 * KiB,
    perInstallation: { name: "reconcile", windowMs: HOUR, limit: 120 },
    // §9: events and current state arrive with #26/#27.
    handler: async () => json(501, { error: "not_implemented" }),
  },
];

const NOTIFICATION_ROUTE: Omit<Route, "path"> = {
  method: "POST", handler: handleNotification, auth: "none", bodyLimit: 64 * KiB, notification: true,
};

export function findRoute(env: Env, method: string, pathname: string): Route | undefined {
  const prefix = "/v1/appstore/notifications/";
  if (pathname.startsWith(prefix)) {
    const secret = env.NOTIFICATION_PATH;
    if (method === "POST" && secret && secret.length >= 16 && pathname === prefix + secret) {
      return { ...NOTIFICATION_ROUTE, path: pathname };
    }
    return undefined;
  }
  return ROUTES.find((r) => r.method === method && r.path === pathname);
}

/** Reads at most `limit` bytes; longer bodies are refused before parsing. */
async function readBody(request: Request, limit: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) throw new ApiError(400, "payload_too_large");
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new ApiError(400, "payload_too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export async function handleRequest(
  request: Request,
  env: Env,
  services: Services,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<Response> {
  const url = new URL(request.url);
  const route = findRoute(env, request.method, url.pathname);
  if (!route) return json(404, { error: "not_found" });
  let rc: RequestContext | undefined;
  try {
    // 2. Body limits before parsing.
    const bodyText = route.bodyLimit > 0 ? await readBody(request, route.bodyLimit) : "";
    // 3. Contexts first (F2): uncached main fence and DB clock, uncached
    // journal flags. Carried through the whole request.
    const [ctx, journalFlags] = await Promise.all([openContext(env.DB), readJournalFlagsUncached(env.JOURNAL)]);
    const flags = await getFlags(env.DB);
    rc = {
      env, request, ctx, flags, services, bodyText,
      journalFence: journalFlags.journalFence,
      deps: { db: env.DB, journal: env.JOURNAL },
      now: ctx.start,
      ip: request.headers.get("cf-connecting-ip") ?? "0.0.0.0",
      waitUntil,
    };
    // 4. Schema compatibility.
    if (!schemaCompatible(flags)) throw new ApiError(503, "temporarily_unavailable", { retryAfter: 60 });
    // 5. Maintenance (Apple notifications get 500 so Apple retries).
    if (journalFlags.maintenanceMode) {
      if (route.notification) return new Response(null, { status: 500 });
      throw new ApiError(503, "maintenance", { retryAfter: 300 });
    }
    // 6. Per-endpoint flags.
    if (route.flag === "registration" && !flags.registrationEnabled) {
      throw new ApiError(503, "registration_unavailable", { retryAfter: 3600 });
    }
    if (route.flag === "provisional" && !flags.provisionalEnabled) {
      throw new ApiError(503, "provisional_unavailable", { retryAfter: 3600 });
    }
    // 7. Per-IP then global limits for unauthenticated routes.
    if (route.auth === "none" && !(await perIpAllowed(env.IP_LIMITER, rc.ip))) throw rateLimited(60);
    const counters: CounterSpec[] = [];
    if (route.global) counters.push(route.global(flags));
    // 8. Authentication, then per-installation limits.
    if (route.auth === "live" || route.auth === "deletable") {
      rc.auth = await authenticate(rc, route.auth === "deletable" ? { allowStatuses: DELETABLE_STATUSES } : {});
      counters.push({ name: "authenticated", windowMs: 3_600_000, limit: flags.authenticatedHourly });
      if (route.perInstallation) {
        const p = route.perInstallation;
        counters.push({ name: `${p.name}:${rc.auth.installationId}`, windowMs: p.windowMs, limit: p.limit });
      }
    }
    if (counters.length > 0) {
      const admitted = await incrementMany(env.DB, ctx, counters);
      if (!admitted.admitted) {
        if (route.notification) return new Response(null, { status: 500 });
        throw rateLimited(admitted.retryAfterS);
      }
    }
    const response = await route.handler(rc);
    if (rc.auth && route.auth === "live") waitUntil(contactUpdate(rc).catch(() => undefined));
    return response;
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    log("request_failed", { code: errorCode(error), stage: route.path.startsWith("/v1/appstore") ? "notification" : route.path });
    if (route.notification) return new Response(null, { status: 500 });
    return errorResponse(new ApiError(503, "temporarily_unavailable", { retryAfter: 30 }));
  } finally {
    if (rc) {
      const ctx = rc.ctx;
      waitUntil(flushUsage(env.DB, ctx, "http").catch(() => undefined));
    }
  }
}
