const updatesUrl = "https://api.tvmaze.com/updates/shows?since=day";
const trackedIds = new Set([83, 593, 3156, 44458]);

export async function observe(db, fetchUpdates = fetch, clock = Date.now) {
  const response = await fetchUpdates(updatesUrl, {
    headers: { Accept: "application/json", "User-Agent": "NextSeason-Cloudflare-POC/1.0" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const retryAfter = response.headers.get("Retry-After");
    throw new Error("TVMaze HTTP " + response.status + (retryAfter ? " Retry-After=" + retryAfter : ""));
  }

  const index = await response.json();
  if (!index || typeof index !== "object" || Array.isArray(index)) {
    throw new Error("Expected a TVMaze ID-to-timestamp object");
  }
  const observedAt = Math.floor(clock() / 1000);
  const writes = [];
  for (const [key, epoch] of Object.entries(index)) {
    if (!/^[1-9][0-9]*$/.test(key) || !Number.isSafeInteger(Number(key))
        || !Number.isSafeInteger(epoch) || epoch <= 0) {
      throw new Error("Malformed TVMaze update index entry");
    }
    const id = Number(key);
    if (!trackedIds.has(id)) continue;
    writes.push(db.prepare(`
      INSERT INTO observations VALUES (?, ?, ?)
      ON CONFLICT(show_id) DO UPDATE SET
        provider_updated_at = excluded.provider_updated_at,
        observed_at = MAX(observations.observed_at, excluded.observed_at)
      WHERE excluded.provider_updated_at >= observations.provider_updated_at
    `).bind(id, epoch, observedAt));
  }
  if (writes.length) await db.batch(writes);
  return writes.length;
}

export async function dispatchPending({ DB, NOTIFICATIONS }, clock = Date.now) {
  const { results } = await DB.prepare(`
    SELECT event_id FROM change_events
    WHERE queued_at IS NULL AND processed_at IS NULL AND dead_lettered_at IS NULL
    ORDER BY recorded_at, event_id LIMIT 20
  `).all();
  if (!results.length) return 0;
  await NOTIFICATIONS.sendBatch(results.map(({ event_id }) => ({ body: { eventId: event_id } })));
  // A lost response or a crash before this write may cause a duplicate send.
  // The consumer's conditional update independently prevents duplicate processing.
  const queuedAt = Math.floor(clock() / 1000);
  await DB.batch(results.map(({ event_id }) => DB.prepare(`
    UPDATE change_events SET queued_at = ? WHERE event_id = ? AND queued_at IS NULL
  `).bind(queuedAt, event_id)));
  return results.length;
}

export default {
  async scheduled(_controller, env) {
    // Drain older work even when TVMaze fails. Run sequentially so this tick
    // can also dispatch events just recorded by the observation.
    const outcomes = [];
    for (const [stage, work] of [
      ["observe", () => observe(env.DB)],
      ["dispatch", () => dispatchPending(env)],
    ]) {
      try {
        console.log({ stage, count: await work() });
      } catch (error) {
        console.error({ stage, error: String(error) });
        outcomes.push(error);
      }
    }
    if (outcomes.length) throw new AggregateError(outcomes, "Monitoring POC run failed");
  },
};
