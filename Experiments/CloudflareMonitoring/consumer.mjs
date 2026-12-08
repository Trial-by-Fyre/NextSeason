const deadLetterQueue = "nextseason-poc-dead-letters";

export default {
  async queue(batch, { DB }) {
    for (const message of batch.messages) {
      try {
        const { eventId } = message.body ?? {};
        if (typeof eventId !== "string" || !/^[1-9]\d*:[1-9]\d*$/.test(eventId)) {
          console.warn({ stage: "discard", reason: "invalid POC message" });
          message.ack();
          continue;
        }

        const observedAt = Math.floor(Date.now() / 1000);
        if (batch.queue === deadLetterQueue) {
          await DB.prepare(`
            UPDATE change_events SET dead_lettered_at = ?
            WHERE event_id = ? AND processed_at IS NULL AND dead_lettered_at IS NULL
          `).bind(observedAt, eventId).run();
        } else {
          const event = await DB.prepare(`
            SELECT simulation, processed_at, dead_lettered_at FROM change_events WHERE event_id = ?
          `).bind(eventId).first();
          if (!event) throw new Error("No visible event for " + eventId);
          if (event.processed_at === null && event.dead_lettered_at === null) {
            if (event.simulation === "permanent"
                || (event.simulation === "transient" && message.attempts === 1)) {
              throw new Error("Simulated " + event.simulation + " failure");
            }
            // The simulated side effect is this database write. An external
            // side effect such as an APNs request has a different crash window.
            await DB.prepare(`
              UPDATE change_events SET processed_at = ?, successful_attempt = ?
              WHERE event_id = ? AND processed_at IS NULL AND dead_lettered_at IS NULL
            `).bind(observedAt, message.attempts, eventId).run();
          }
        }
        message.ack();
      } catch (error) {
        console.warn({ stage: "consume", queue: batch.queue, attempt: message.attempts, error: String(error) });
        message.retry({ delaySeconds: 1 });
      }
    }
  },
};
