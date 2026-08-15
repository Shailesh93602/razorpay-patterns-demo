/**
 * verify-payment-route.integration.test.ts
 *
 * Exercises the ACTUAL `app/api/verify-payment/route.ts` handler.
 *
 * The pre-existing `verify-payment.test.ts` re-implements `computeSignature`
 * and `verifySignature` inside the test file and asserts against its own copy.
 * That proves HMAC-SHA256 works — it would keep passing if the route were
 * deleted, if it compared the wrong string, or if it used the webhook secret
 * instead of KEY_SECRET. These tests drive the deployed handler.
 *
 * No Razorpay API call: the client-callback signature is a local HMAC of
 * `{order_id}|{payment_id}` with KEY_SECRET, reproducible offline.
 */

import crypto from "node:crypto";

const KEY_SECRET = "rzp_test_key_secret_local_only";
process.env.RAZORPAY_KEY_SECRET = KEY_SECRET;

type VerifyRoute = typeof import("@/app/api/verify-payment/route");
let POST: VerifyRoute["POST"];

beforeAll(async () => {
  ({ POST } = await import("@/app/api/verify-payment/route"));
});

function checkoutSignature(
  orderId: string,
  paymentId: string,
  secret: string = KEY_SECRET,
) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/verify-payment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

const ORDER_ID = "order_Mk82n6fzMz2PxG";
const PAYMENT_ID = "pay_Mk82r5gvHeJzXn";

describe("POST /api/verify-payment", () => {
  it("ACCEPTS the genuine Checkout.js callback signature", async () => {
    const res = await post({
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
      razorpay_signature: checkoutSignature(ORDER_ID, PAYMENT_ID),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      verified: true,
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
    });
  });

  it("REJECTS a forged success callback (attacker never paid)", async () => {
    const res = await post({
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
      razorpay_signature: crypto.randomBytes(32).toString("hex"),
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ ok: false });
  });

  it("REJECTS a signature replayed onto a DIFFERENT order", async () => {
    // The whole point of signing order_id|payment_id: a signature captured
    // from one order must not validate another.
    const signature = checkoutSignature(ORDER_ID, PAYMENT_ID);
    const res = await post({
      razorpay_order_id: "order_SOMEONE_ELSES",
      razorpay_payment_id: PAYMENT_ID,
      razorpay_signature: signature,
    });

    expect(res.status).toBe(400);
  });

  it("REJECTS a signature replayed with a different payment id", async () => {
    const res = await post({
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: "pay_SWAPPED",
      razorpay_signature: checkoutSignature(ORDER_ID, PAYMENT_ID),
    });

    expect(res.status).toBe(400);
  });

  it("REJECTS a signature made with the WEBHOOK secret instead of KEY_SECRET", async () => {
    // Razorpay uses two different secrets for two different trust boundaries.
    // Mixing them up is the most likely wiring mistake in this integration.
    const res = await post({
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
      razorpay_signature: checkoutSignature(
        ORDER_ID,
        PAYMENT_ID,
        "the_webhook_secret_not_the_key_secret",
      ),
    });

    expect(res.status).toBe(400);
  });

  it("rejects a short signature without crashing on timingSafeEqual", async () => {
    // crypto.timingSafeEqual throws if the buffers differ in length; the route
    // must length-check first or a 3-byte signature becomes a 500.
    const res = await post({
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
      razorpay_signature: "abc",
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ ok: false });
  });

  it.each([
    [
      "razorpay_order_id",
      { razorpay_payment_id: PAYMENT_ID, razorpay_signature: "x" },
    ],
    [
      "razorpay_payment_id",
      { razorpay_order_id: ORDER_ID, razorpay_signature: "x" },
    ],
    [
      "razorpay_signature",
      { razorpay_order_id: ORDER_ID, razorpay_payment_id: PAYMENT_ID },
    ],
  ])("returns 400 when %s is missing", async (_field, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
  });

  it("returns 400 on a malformed JSON body", async () => {
    const res = await post("{ not json");
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "Invalid JSON body",
    });
  });

  it("does NOT mark anything as paid — it only reports the signature is genuine", async () => {
    // Documented contract: the webhook is the authoritative source of truth,
    // this endpoint is the fraud gate for immediate UX. If a future change
    // makes this route flip billing state, this assertion should be revisited
    // deliberately rather than silently.
    const res = await post({
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
      razorpay_signature: checkoutSignature(ORDER_ID, PAYMENT_ID),
    });
    const body = await res.json();

    expect(body).not.toHaveProperty("paid");
    expect(body).not.toHaveProperty("status");
    expect(body.verified).toBe(true);
  });
});
