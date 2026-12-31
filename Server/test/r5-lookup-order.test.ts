// R5 (Phase 2 §5.3, ChatGPT review 3; required before production after the
// Dec 30 validation): a lookup's status is ordered by the lookup's start time
// on the database clock, not by Apple's signedRenewalInfo.signedDate; it is
// applied only under the version check, so it loses to any notification
// merged after the lookup started.

import { describe, expect, it } from "vitest";
import { appTx, Client, fakeJws, NOTIFICATION_PATH, tx, type Device } from "./api";
import { db, useFreshDatabases } from "./helpers";

useFreshDatabases();

const H = 3_600_000;
let revision = 0;
const evidence = (c: Client, d: Device) =>
  c.call("POST", "/v1/entitlements/evidence", {
    device: d,
    body: { evidenceRevision: ++revision, complete: true, appTransactionJWS: appTx("A"),
      transactionJWS: [fakeJws(tx({ originalTransactionId: "S1", appTransactionId: "A" }))] },
  });
const notify = (c: Client, type: string, status: number, t: object, signedDate: number) =>
  c.call("POST", NOTIFICATION_PATH, {
    body: {
      signedPayload: fakeJws({
        notificationUUID: crypto.randomUUID(), notificationType: type, subtype: null, signedDate, environment: "Xcode", status,
        signedRenewalInfo: null, signedTransactionInfo: fakeJws(t),
      }),
    },
  });
const status = () => db().prepare(`SELECT status, status_order_key, status_source FROM sub_status`)
  .first<{ status: number; status_order_key: number; status_source: string }>();
const lookupAgain = () => db().prepare(`UPDATE apple_lookups SET fetched_at = 0, refresh_required = 0`).run();

describe("R5: lookup statuses are ordered by the lookup's start time", () => {
  it("stores the database start time as the order key, not Apple's signedDate", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1", {}, 1, { signedDate: Date.now() - 5 * H });
    const before = Date.now();
    await evidence(c, d);
    const s = await status();
    expect(s?.status_source).toBe("lookup");
    expect(s!.status_order_key).toBeGreaterThanOrEqual(before - 1000);
    expect(s!.status_order_key).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("a lookup started after a notification applies even if Apple's signedDate is older", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    await evidence(c, d);
    // A notification signed after that lookup started ends the subscription.
    const expiredAt = (await status())!.status_order_key + 5;
    expect((await notify(c, "EXPIRED", 2, tx({ originalTransactionId: "S1", expiresDate: expiredAt }), expiredAt)).status).toBe(200);
    expect((await status())?.status).toBe(2);
    await new Promise((r) => setTimeout(r, 20));

    // Apple now answers active (for example after a resubscription), but with
    // a signedDate before the notification's.
    c.services.apple.setActive("S1", {}, 1, { signedDate: expiredAt - H });
    await lookupAgain();
    await evidence(c, d);
    expect(await status()).toMatchObject({ status: 1, status_source: "lookup" });
  });

  it("loses to a notification merged while the lookup was in flight, even one signed before it started", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    await evidence(c, d);
    const first = (await status())!.status_order_key;
    await new Promise((r) => setTimeout(r, 20));
    c.services.apple.setActive("S1", {}, 1, { signedDate: Date.now() + H });
    c.services.apple.during = async () => {
      c.services.apple.during = undefined;
      // Signed after the stored status but before this lookup started, so the
      // ordering alone would let the lookup win; the version check doesn't.
      const at = first + 1;
      expect((await notify(c, "EXPIRED", 2, tx({ originalTransactionId: "S1", expiresDate: at }), at)).status).toBe(200);
    };
    await lookupAgain();
    await evidence(c, d);
    expect((await status())?.status).toBe(2);
    expect((await db().prepare(`SELECT refresh_required FROM apple_lookups`).first<{ refresh_required: number }>())?.refresh_required).toBe(1);
  });

  it("a notification signed after the lookup started still wins afterwards", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    await evidence(c, d);
    const key = (await status())!.status_order_key;
    const later = key + 1000;
    expect((await notify(c, "EXPIRED", 2, tx({ originalTransactionId: "S1", expiresDate: later - 10 }), later)).status).toBe(200);
    expect(await status()).toMatchObject({ status: 2, status_source: "notification" });
  });
});
