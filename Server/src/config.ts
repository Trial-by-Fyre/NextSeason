// Configuration flags (design §7.3). Flags are cached for 60 s per isolate.
// The fence is never read from here: openContext reads it uncached.

export const MIN_SCHEMA = 5;
/** Highest breaking (contract) schema version this build understands (§9). */
export const KNOWN_BREAKING_SCHEMA = 2;
const FLAG_TTL_MS = 60_000;

export interface Flags {
  schemaVersion: number;
  breakingSchemaVersion: number;
  registrationEnabled: boolean;
  provisionalEnabled: boolean;
  pushEnabled: boolean;
  pushRolloutPercent: number;
  motnEnabled: boolean;
  tvmazeEnabled: boolean;
  dispatchEnabled: boolean;
  minBundleVersion: string;
  motnCycleAnchorDay: number;
  // Phase 2 (#25)
  provisionalCap: number;
  restoreRefreshUntil: number;
  appleStatusHourly: number;
  appleHistoryHourly: number;
  verificationsHourly: number;
  newShowDaily: number;
  authenticatedHourly: number;
  /** Accept App Attest attestations without the iOS 27 extensions (#25, Dec 22). */
  legacyAttestationEnabled: boolean;
  // Phase 3b (#26): the owner changes these with motn-limits.
  motnHardLimit: number;
  motnPlanningLimit: number;
  motnProvisionalLimit: number;
}

let cache: { flags: Flags; at: number } | undefined;

export function clearFlagCache(): void {
  cache = undefined;
}

export async function getFlags(db: D1Database, nowMs = Date.now()): Promise<Flags> {
  if (cache && nowMs - cache.at < FLAG_TTL_MS) return cache.flags;
  const { results } = await db
    .prepare(`SELECT key, value FROM config`)
    .all<{ key: string; value: string }>();
  const map = new Map(results.map((r) => [r.key, r.value]));
  const num = (k: string, d = 0) => Number(map.get(k) ?? d);
  const bool = (k: string) => map.get(k) === "1";
  const flags: Flags = {
    schemaVersion: num("schema_version"),
    breakingSchemaVersion: num("breaking_schema_version"),
    registrationEnabled: bool("registration_enabled"),
    provisionalEnabled: bool("provisional_enabled"),
    pushEnabled: bool("push_enabled"),
    pushRolloutPercent: num("push_rollout_percent"),
    motnEnabled: bool("motn_enabled"),
    tvmazeEnabled: bool("tvmaze_enabled"),
    dispatchEnabled: bool("dispatch_enabled"),
    minBundleVersion: map.get("min_bundle_version") ?? "0",
    motnCycleAnchorDay: num("motn_cycle_anchor_day", 1),
    provisionalCap: num("provisional_cap", 100),
    restoreRefreshUntil: num("restore_refresh_until", 0),
    appleStatusHourly: num("apple_status_hourly", 3000),
    appleHistoryHourly: num("apple_history_hourly", 300),
    verificationsHourly: num("verifications_hourly", 3000),
    newShowDaily: num("new_show_daily", 5000),
    authenticatedHourly: num("authenticated_hourly", 20000),
    legacyAttestationEnabled: bool("legacy_attestation_enabled"),
    motnHardLimit: num("motn_hard_limit", 1000),
    motnPlanningLimit: num("motn_planning_limit", 800),
    motnProvisionalLimit: num("motn_provisional_limit", 80),
  };
  cache = { flags, at: nowMs };
  return flags;
}

/** Read-only mode when the database is older than this build needs, or has a
 *  breaking change this build doesn't know (design §9, review 1 M8). */
export function schemaCompatible(flags: Flags): boolean {
  return flags.schemaVersion >= MIN_SCHEMA && flags.breakingSchemaVersion <= KNOWN_BREAKING_SCHEMA;
}
