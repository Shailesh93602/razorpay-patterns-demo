/**
 * webhook-route.integration.test.ts
 *
 * Adversarial verification of the ACTUAL deployed handler
 * (`app/api/webhook/route.ts`) against a REAL Redis.
 *
 * Why this file exists: before it, the suite had 30 tests and not one of them
 * touched a route handler or the SETNX guard. `verify-payment.test.ts` even
 * re-implements the HMAC algorithm inside the test file, so it would still
 * pass if the route were deleted.
 *
 * No Razorpay API call is made anywhere. Razorpay webhook signatures are a
 * plain HMAC-SHA256 of the raw body with the webhook secret, so signing
 * locally with a local secret exercises the identical verification path a
 * real delivery would.
 *
 * Requires a Redis at redis://localhost:6379 (override with TEST_REDIS_URL).
 */

import crypto from "node:crypto";

const WEBHOOK_SECRET = "whsec_rzp_test_local_only";

// Must be set before the route + idempotency modules load their singletons.
process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.REDIS_URL =
  process.env.TEST_REDIS_URL ?? "redis://localhost:6379/9";

type WebhookRoute = typeof import("@/app/api/webhook/route");

let POST: WebhookRoute["POST"];
let redis: import("ioredis").default;

beforeAll(async () => {
  ({ POST } = await import("@/app/api/webhook/route"));
  const Redis = (await import("ioredis")).default;
  redis = new Redis(process.env.REDIS_URL as string);
  await redis.flushdb(); // db 9 is a scratch database
});

afterAll(async () => {
  await redis.flushdb();
  await redis.quit();
  const { disconnectRedis } = await import("@/lib/idempotency");
  await disconnectRedis();
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sign(rawBody: string, secret: string = WEBHOOK_SECRET): string {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

function paymentEvent(paymentId: string, amount = 9900) {
  return {
    entity: "event",
    account_id: "acc_test",
    event: "payment.captured",
    contains: ["payment"],
    payload: {
      payment: {
        entity: {
          id: paymentId,
          entity: "payment",
          amount,
          currency: "INR",
          status: "captured",
        },
      },
    },
    created_at: Math.floor(Date.now() / 1000),
  };
}

function post(body: string, headers: Record<string, string> = {}) {
  return POST(
    new Request("http://localhost/api/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    }),
  );
}

function uniqueId(prefix: string) {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

// ─── A. Signature verification ───────────────────────────────────────────────

describe("webhook signature verification", () => {
  it("ACCEPTS a correctly signed body", async () => {
    const body = JSON.stringify(paymentEvent(uniqueId("pay_ok")));
    const res = await post(body, { "x-razorpay-signature": sign(body) });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      duplicate: false,
      eventType: "payment.captured",
    });
  });

  it("REJECTS a tampered body carrying the original signature", async () => {
    const original = JSON.stringify(paymentEvent(uniqueId("pay_tamper"), 9900));
    const signature = sign(original);

    // Attacker keeps the signature, rewrites the amount.
    const tampered = original.replace('"amount":9900', '"amount":1');
    expect(tampered).not.toBe(original);

    const res = await post(tampered, { "x-razorpay-signature": signature });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "Invalid signature",
    });
  });

  it("REJECTS a request with no signature header", async () => {
    const body = JSON.stringify(paymentEvent(uniqueId("pay_nosig")));
    const res = await post(body);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "Missing X-Razorpay-Signature header",
    });
  });

  it("REJECTS a signature computed with a different secret", async () => {
    const body = JSON.stringify(paymentEvent(uniqueId("pay_wrongsecret")));
    const res = await post(body, {
      "x-razorpay-signature": sign(body, "attacker_secret"),
    });

    expect(res.status).toBe(400);
  });

  it("verifies the RAW bytes — a re-serialized body is rejected", async () => {
    // Razorpay ships no constructEvent helper, so the raw-body discipline is
    // entirely on this handler. If it ever read request.json() and
    // re-stringified before hashing, key order and whitespace would shift and
    // verification would silently break in production. This pins it.
    const event = paymentEvent(uniqueId("pay_raw"));
    const canonical = JSON.stringify(event);
    const signature = sign(canonical);

    const reserialized = JSON.stringify(event, null, 2);
    expect(reserialized).not.toBe(canonical);
    expect(JSON.parse(reserialized)).toEqual(JSON.parse(canonical));

    const rejected = await post(reserialized, {
      "x-razorpay-signature": signature,
    });
    expect(rejected.status).toBe(400);

    const accepted = await post(canonical, {
      "x-razorpay-signature": signature,
    });
    expect(accepted.status).toBe(200);
  });

  it("rejects an unsigned body BEFORE parsing it (malformed JSON still 400s on signature)", async () => {
    const res = await post("{not json at all", {
      "x-razorpay-signature": "deadbeef",
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "Invalid signature",
    });
  });

  it("rejects a correctly signed but malformed JSON body with 400", async () => {
    const body = "{not json at all";
    const res = await post(body, { "x-razorpay-signature": sign(body) });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "Invalid JSON body",
    });
  });
});

// ─── B. Idempotency under a real concurrent race ─────────────────────────────

describe("idempotency (real Redis, real concurrency)", () => {
  it("suppresses duplicates when 25 identical deliveries land CONCURRENTLY", async () => {
    const paymentId = uniqueId("pay_race");
    const body = JSON.stringify(paymentEvent(paymentId));
    const signature = sign(body);

    const responses = await Promise.all(
      Array.from({ length: 25 }, () =>
        post(body, { "x-razorpay-signature": signature }),
      ),
    );
    const bodies = await Promise.all(responses.map((r) => r.json()));

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(bodies.filter((b) => b.duplicate === false)).toHaveLength(1);
    expect(bodies.filter((b) => b.duplicate === true)).toHaveLength(24);
  });

  it("suppresses a duplicate delivered later (Razorpay retry)", async () => {
    const body = JSON.stringify(paymentEvent(uniqueId("pay_seq")));
    const signature = sign(body);

    const first = await post(body, { "x-razorpay-signature": signature });
    const second = await post(body, { "x-razorpay-signature": signature });

    await expect(first.json()).resolves.toMatchObject({ duplicate: false });
    await expect(second.json()).resolves.toMatchObject({ duplicate: true });
  });

  it("writes the dedup key with a real 24h TTL", async () => {
    const paymentId = uniqueId("pay_ttl");
    const body = JSON.stringify(paymentEvent(paymentId));
    await post(body, { "x-razorpay-signature": sign(body) });

    const ttl = await redis.ttl(`razorpay:event:payment:${paymentId}`);
    expect(ttl).toBeGreaterThan(86_000);
    expect(ttl).toBeLessThanOrEqual(86_400);
  });

  it("after the key expires, the same event is processed again", async () => {
    const paymentId = uniqueId("pay_expiry");
    const body = JSON.stringify(paymentEvent(paymentId));
    const signature = sign(body);

    await post(body, { "x-razorpay-signature": signature });
    await redis.del(`razorpay:event:payment:${paymentId}`);

    const again = await post(body, { "x-razorpay-signature": signature });
    await expect(again.json()).resolves.toMatchObject({ duplicate: false });
  });

  it("does NOT deduplicate two distinct payment events", async () => {
    const a = JSON.stringify(paymentEvent(uniqueId("pay_a")));
    const b = JSON.stringify(paymentEvent(uniqueId("pay_b")));

    const resA = await post(a, { "x-razorpay-signature": sign(a) });
    const resB = await post(b, { "x-razorpay-signature": sign(b) });

    await expect(resA.json()).resolves.toMatchObject({ duplicate: false });
    await expect(resB.json()).resolves.toMatchObject({ duplicate: false });
  });
});

// ─── C. Entity types outside the four hard-coded ones ────────────────────────

describe("event-id derivation must not collide across distinct events", () => {
  function invoiceEvent(invoiceId: string) {
    return {
      entity: "event",
      event: "invoice.paid",
      contains: ["invoice"],
      payload: { invoice: { entity: { id: invoiceId, entity: "invoice" } } },
      created_at: Math.floor(Date.now() / 1000),
    };
  }

  it("processes TWO DIFFERENT invoice.paid events (regression: both used to map to 'unknown')", async () => {
    // The bug: extractEventId only knew payment/order/subscription/refund.
    // Every other Razorpay event type (invoice, payment_link, settlement,
    // virtual_account, transfer, fund_account...) fell through to the literal
    // string "unknown", so they ALL shared the dedup key
    // `razorpay:event:unknown`. The first such event in any 24h window
    // claimed the key and every unrelated one after it was silently dropped
    // as a "duplicate" and never dispatched. That is data loss, not dedup.
    const first = JSON.stringify(invoiceEvent(uniqueId("inv_first")));
    const second = JSON.stringify(invoiceEvent(uniqueId("inv_second")));

    const resFirst = await post(first, { "x-razorpay-signature": sign(first) });
    const resSecond = await post(second, {
      "x-razorpay-signature": sign(second),
    });

    const bodyFirst = await resFirst.json();
    const bodySecond = await resSecond.json();

    expect(bodyFirst.duplicate).toBe(false);
    expect(bodySecond.duplicate).toBe(false);
    expect(bodyFirst.eventId).not.toBe(bodySecond.eventId);
    expect(bodyFirst.eventId).not.toBe("unknown");
  });

  it("still deduplicates a genuine retry of an invoice event", async () => {
    const body = JSON.stringify(invoiceEvent(uniqueId("inv_retry")));
    const signature = sign(body);

    const first = await post(body, { "x-razorpay-signature": signature });
    const second = await post(body, { "x-razorpay-signature": signature });

    await expect(first.json()).resolves.toMatchObject({ duplicate: false });
    await expect(second.json()).resolves.toMatchObject({ duplicate: true });
  });

  it("falls back to a body fingerprint when no entity id can be found", async () => {
    // Shapeless events still need a stable, NON-COLLIDING key. A digest of
    // the raw body dedups a byte-identical retry while keeping two different
    // events distinct.
    const makeShapeless = (marker: string) =>
      JSON.stringify({
        entity: "event",
        event: "account.updated",
        payload: { account: { note: marker } },
      });

    const a = makeShapeless("alpha");
    const b = makeShapeless("beta");

    const resA = await post(a, { "x-razorpay-signature": sign(a) });
    const resARetry = await post(a, { "x-razorpay-signature": sign(a) });
    const resB = await post(b, { "x-razorpay-signature": sign(b) });

    const bodyA = await resA.json();
    const bodyARetry = await resARetry.json();
    const bodyB = await resB.json();

    expect(bodyA.duplicate).toBe(false);
    expect(bodyARetry.duplicate).toBe(true); // byte-identical retry -> dedup
    expect(bodyB.duplicate).toBe(false); // different event -> NOT dropped
    expect(bodyA.eventId).not.toBe(bodyB.eventId);
  });
});
