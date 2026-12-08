# NextSeason Cloudflare monitoring proof of concept

This experiment uses public TVMaze metadata and synthetic change events. The producer and consumer are separate Workers. They share one local D1 binding, and the Queue carries only a synthetic event ID. The consumer's only side effect is a database update. Start in this directory.

## Automated tests

Use Node.js 24 or later with `node:sqlite`. The tests have no package dependencies and use the checked-in SQL migration with in-memory SQLite, fixture HTTP responses, and a simulated Queue binding. They do not use a Cloudflare account.

```sh
node test/pipeline.test.mjs
```

Seven scenarios cover timestamp idempotency and regressions, invalid responses and HTTP 429, transaction rollback, dispatch recovery while TVMaze is unavailable, ambiguous enqueue and duplicate delivery, retry exhaustion with simulated dead-letter delivery, and ES256 signing with a generated test key.

## Wrangler local smoke test

This procedure uses Wrangler 4 with local bindings. The database ID is a placeholder. Run from the directory containing both configs. The first install requires access to the npm registry. The cron test makes one request to TVMaze each time it is triggered. [Local Queues](https://developers.cloudflare.com/queues/configuration/local-development/) · [D1 commands](https://developers.cloudflare.com/workers/wrangler/commands/d1/) · [Cron test route](https://developers.cloudflare.com/workers/examples/multiple-cron-triggers/)

1. Apply the migration, then seed two events in the local database. The first event succeeds after a retry. The second reaches the dead-letter queue. The fixture dates are synthetic.

   ```sh
   npx wrangler@4 d1 migrations apply DB --local --persist-to .wrangler/state \
     -c wrangler.producer.json
   npx wrangler@4 d1 execute DB --local --persist-to .wrangler/state \
     -c wrangler.producer.json --command \
     "INSERT OR IGNORE INTO change_events
       (event_id, show_id, provider_updated_at, recorded_at, simulation)
      VALUES ('593:101', 593, 101, unixepoch(), 'transient'),
             ('593:102', 593, 102, unixepoch(), 'permanent');"
   ```

2. Start the local producer and consumer. From a second terminal, invoke the producer's scheduled handler once. A TVMaze failure surfaces in the scheduled result while pending dispatch still runs. Inspect the producer and consumer logs, then allow a few seconds for retries and the dead-letter consumer.

   ```sh
   npx wrangler@4 dev -c wrangler.producer.json -c wrangler.consumer.json \
     --ip 127.0.0.1 --port 8787 --test-scheduled --persist-to .wrangler/state
   ```

   ```sh
   curl -sS -i 'http://127.0.0.1:8787/cdn-cgi/local/scheduled?cron=0+%2A%2F3+%2A+%2A+%2A'
   ```

3. Stop Wrangler with Control-C and query the same local database.

   ```sh
   npx wrangler@4 d1 execute DB --local --persist-to .wrangler/state \
     -c wrangler.producer.json --command \
     "SELECT * FROM observations ORDER BY show_id;
      SELECT event_id, recorded_at, queued_at, processed_at, successful_attempt,
             dead_lettered_at FROM change_events ORDER BY event_id;"
   ```

   Expect a recorded and queued row for each fixture. `593:101` should have `processed_at` and `successful_attempt = 2`. `593:102` should have `dead_lettered_at` with no `processed_at`. Observation rows depend on which of the four tracked IDs TVMaze includes that day. The first sighting of each ID establishes a baseline. A later higher timestamp creates one synthetic event. Repeated timestamps do not create events.

**Cleanup.** Stop Wrangler and remove this experiment's `.wrangler/state` directory if you want to reset the fixtures and local database. There are no remote resources to clean up from the local workflow.

## Meaning of the states

| Field | Meaning |
| --- | --- |
| `recorded_at` | The change is durable in the database. |
| `queued_at` | The producer recorded an acknowledged enqueue. A lost send response or a failed marker write can leave it unset even if the consumer has run. |
| `processed_at` | The consumer atomically completed its simulated work. |
| `dead_lettered_at` | The dead-letter consumer recorded exhausted work. The record remains available for inspection. |

The next cron run retries rows without a confirmed dispatch, even when the TVMaze fetch fails. The prototype leaves expired queued work and dead-letter replay for operator investigation. It contains no APNs client, device data, cloud deployment instructions or application integration. See the [investigation report](../../Documentation/Reviews/2026-12-08-cloudflare-monitoring-poc.md) for the tests that ran and the remaining verification.
