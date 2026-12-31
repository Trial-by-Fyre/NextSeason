// Worker bindings and configuration (Phase 1 §1, Phase 2 §2.1).
// Secrets (Wrangler secrets, never committed): APPLE_API_*, NOTIFICATION_PATH,
// STOREKIT_TEST_ROOT_B64 (dev drill only). Everything else is configuration.

import type { DispatchMessage } from "./outbox";

export type Backend = "dev" | "beta" | "prod";

export interface Env {
  BACKEND: Backend;
  DB: D1Database;
  JOURNAL: D1Database;
  DISPATCH: Queue<DispatchMessage>;
  /** Per-IP limiter for unauthenticated routes (Rate Limiting binding). */
  IP_LIMITER?: RateLimit;
  /** App identity (configuration, spec §1.6). */
  TEAM_ID?: string;
  BUNDLE_ID?: string;
  /** Numeric App Store app ID; required in prod for StoreKit verification. */
  APP_APPLE_ID?: string;
  /** Random path segment for App Store Server Notifications (secret). */
  NOTIFICATION_PATH?: string;
  /** App Store Server API in-app purchase key (secrets). */
  APPLE_API_ISSUER_ID?: string;
  APPLE_API_KEY_ID?: string;
  APPLE_API_PRIVATE_KEY?: string;
  /** dev only: base64 DER of an extra StoreKit root (local test CA, §1.5). */
  STOREKIT_TEST_ROOT_B64?: string;
}
