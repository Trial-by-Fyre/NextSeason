// Test helpers: fresh databases, fault injection, a fake queue, and a restore
// simulation that rewinds every table including sqlite_sequence.

import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach } from "vitest";
import { clearFlagCache } from "../src/config";
import { clearJournalCache } from "../src/journal";
import type { DispatchMessage } from "../src/outbox";

export function useFreshDatabases(): void {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.MAIN_MIGRATIONS);
    await applyD1Migrations(env.JOURNAL, env.JOURNAL_MIGRATIONS);
    clearFlagCache();
    clearJournalCache();
  });
  afterEach(async () => {
    await reset();
  });
}

export const db = () => env.DB;
export const journal = () => env.JOURNAL;

// ------------------------------------------------------- fault injection
export type BatchFault = "error" | "timeout_after_commit";

export interface FaultPlan {
  /** Called before each batch with its 1-based index; may await to interleave. */
  beforeBatch?: (index: number, statements: D1PreparedStatement[]) => Promise<void> | void;
  /** Fault for a given batch index. */
  fault?: (index: number) => BatchFault | undefined;
}

/** Wraps a D1Database so batches can be delayed, failed, or reported as
 *  failed after they committed. Everything else passes through. */
export function faulty(target: D1Database, plan: FaultPlan): D1Database & { batches: number } {
  const state = { batches: 0 };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === "batches") return state.batches;
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const index = ++state.batches;
          await plan.beforeBatch?.(index, statements);
          const fault = plan.fault?.(index);
          if (fault === "error") throw new Error("D1_ERROR: injected failure");
          const result = await obj.batch(statements);
          if (fault === "timeout_after_commit") throw new Error("D1_ERROR: injected timeout");
          return result;
        };
      }
      const value = Reflect.get(obj, prop);
      return typeof value === "function" ? value.bind(obj) : value;
    },
  }) as D1Database & { batches: number };
}

/** A database in which every statement matching `sql` fails when it runs, and
 *  with it its whole batch. `times`: only the first ones. */
export function failingOn(target: D1Database, sql: RegExp, times = Infinity): D1Database & { failed: number } {
  let failed = 0;
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === "failed") return failed;
      if (prop === "prepare") return (text: string) => {
        if (!sql.test(text) || failed >= times) return obj.prepare(text);
        failed++;
        return obj.prepare("SELECT injected FROM failure");
      };
      const value = Reflect.get(obj, prop);
      return typeof value === "function" ? value.bind(obj) : value;
    },
  }) as D1Database & { failed: number };
}

// ----------------------------------------------------------- fake queue
export class FakeQueue {
  sent: { body: DispatchMessage }[] = [];
  failNext = 0;
  async sendBatch(messages: Iterable<MessageSendRequest<DispatchMessage>>): Promise<QueueSendBatchResponse> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("Queue send failed (injected)");
    }
    for (const m of messages) this.sent.push({ body: m.body });
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as unknown as QueueSendBatchResponse;
  }
  async send(body: DispatchMessage): Promise<QueueSendResponse> {
    await this.sendBatch([{ body }]);
    return {} as QueueSendResponse;
  }
  asQueue(): Queue<DispatchMessage> {
    return this as unknown as Queue<DispatchMessage>;
  }
}

export interface FakeMessage extends Message<DispatchMessage> {
  outcome?: "ack" | "retry";
  retryDelay?: number;
}

export function messageBatch(
  queue: string,
  bodies: DispatchMessage[],
  attempts = 1,
): Omit<MessageBatch<DispatchMessage>, "messages"> & { messages: FakeMessage[] } {
  const messages: FakeMessage[] = bodies.map((body, i) => {
    const m: FakeMessage = {
      id: `m${i}`,
      timestamp: new Date(),
      body,
      attempts,
      ack() { m.outcome = "ack"; },
      retry(options?: QueueRetryOptions) { m.outcome = "retry"; m.retryDelay = options?.delaySeconds; },
    } as FakeMessage;
    return m;
  });
  return {
    queue,
    messages,
    metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
    ackAll() { messages.forEach((m) => m.ack()); },
    retryAll() { messages.forEach((m) => m.retry()); },
  };
}

// ---------------------------------------------------- restore simulation
export type Snapshot = Map<string, Record<string, unknown>[]>;

async function userTables(database: D1Database): Promise<string[]> {
  const { results } = await database
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`,
    )
    .all<{ name: string }>();
  return results.map((r) => r.name);
}

/** Captures every row, including sqlite_sequence (AUTOINCREMENT state). */
export async function takeSnapshot(database: D1Database): Promise<Snapshot> {
  const snap: Snapshot = new Map();
  for (const table of [...(await userTables(database)), "sqlite_sequence"]) {
    const { results } = await database.prepare(`SELECT * FROM "${table}"`).all<Record<string, unknown>>();
    snap.set(table, results);
  }
  return snap;
}

/** Rewinds the database to the snapshot, as a Time Travel restore would. */
export async function restoreSnapshot(database: D1Database, snap: Snapshot): Promise<void> {
  const statements: D1PreparedStatement[] = [database.prepare(`PRAGMA defer_foreign_keys = on`)];
  for (const table of snap.keys()) statements.push(database.prepare(`DELETE FROM "${table}"`));
  for (const [table, rows] of snap) {
    for (const row of rows) {
      const cols = Object.keys(row);
      statements.push(
        database
          .prepare(`INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
          .bind(...cols.map((c) => toBindable(row[c]))),
      );
    }
  }
  await database.batch(statements);
}

function toBindable(value: unknown): unknown {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value ?? null;
}

export async function setFlag(key: string, value: string): Promise<void> {
  await env.DB.prepare(`UPDATE config SET value = ? WHERE key = ?`).bind(value, key).run();
  clearFlagCache();
}

export async function setMaintenance(on: boolean): Promise<void> {
  await env.JOURNAL.prepare(`UPDATE flags SET maintenance_mode = ? WHERE id = 1`).bind(on ? 1 : 0).run();
  clearJournalCache();
}

export async function count(sql: string, ...params: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...params).first<Record<string, number>>();
  return Number(Object.values(row ?? { n: 0 })[0] ?? 0);
}
