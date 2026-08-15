import crypto from "node:crypto";
import Razorpay from "razorpay";

/**
 * Lazily instantiated Razorpay client shared across Next.js route handlers.
 *
 * We intentionally do NOT throw at import time — the Next.js build imports
 * route modules to collect metadata, and we don't want missing env vars to
 * break a static build. Routes validate on first call instead.
 */
let razorpayClient: Razorpay | null = null;

export function getRazorpay(): Razorpay {
  if (!razorpayClient) {
    const key_id = process.env.RAZORPAY_KEY_ID;
    const key_secret = process.env.RAZORPAY_KEY_SECRET;
    if (!key_id || !key_secret) {
      throw new Error(
        "RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set. See .env.example.",
      );
    }
    razorpayClient = new Razorpay({ key_id, key_secret });
  }
  return razorpayClient;
}

export function getWebhookSecret(): string {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error("RAZORPAY_WEBHOOK_SECRET is not configured.");
  }
  return secret;
}

/**
 * Verify a Razorpay webhook signature.
 *
 * Razorpay signs the raw request body with your webhook secret using
 * HMAC-SHA256. The expected signature arrives in the `X-Razorpay-Signature`
 * header. This function re-computes the HMAC and constant-time-compares it
 * to the header value.
 *
 * IMPORTANT: pass the RAW request body string — JSON.parse-then-stringify
 * will reorder keys and break the signature. In Next.js route handlers,
 * that means `await request.text()`, not `await request.json()`.
 */
export function verifyWebhookSignature(
  rawBody: string,
  headerSignature: string,
  secret: string = getWebhookSecret(),
): boolean {
  if (!headerSignature) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  // constant-time comparison — short-circuits would leak timing information
  const expectedBuf = Buffer.from(expected);
  const actualBuf = Buffer.from(headerSignature);
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/** Entities checked first, in this order, when an event carries several. */
const PREFERRED_ENTITIES = [
  "payment",
  "order",
  "subscription",
  "refund",
] as const;

function entityIdAt(
  container: Record<string, unknown>,
  key: string,
): string | undefined {
  const entity = (container[key] as { entity?: { id?: unknown } } | undefined)
    ?.entity;
  return typeof entity?.id === "string" && entity.id ? entity.id : undefined;
}

/**
 * Extract a stable idempotency key from a Razorpay webhook payload.
 *
 * Razorpay doesn't ship a top-level `event.id` the way Stripe does, so we
 * derive one from the underlying entity (payment/order/refund/...) — whichever
 * entity is the subject of this event.
 *
 * Resolution order:
 *   1. The four common entities, in PREFERRED_ENTITIES order, so an
 *      `order.paid` that carries both a payment and an order keys on the
 *      payment (the narrower fact).
 *   2. ANY other entity in the payload container. Razorpay has many more
 *      event families than those four — invoice, payment_link, settlement,
 *      virtual_account, transfer, fund_account, account... Hard-coding four
 *      of them meant every other event type collapsed to the literal string
 *      "unknown" and therefore shared ONE dedup key: the first such event in
 *      a 24h window claimed it and every unrelated event after it was
 *      silently dropped as a "duplicate". That is data loss, not dedup.
 *   3. A fingerprint of the raw body, when the caller supplies it. A digest
 *      dedups a byte-identical retry while keeping two different events
 *      distinct — which is exactly the property `unknown` lacked. If Razorpay
 *      ever re-delivers a semantically identical event with different bytes,
 *      this fails OPEN (reprocesses) rather than closed (drops) — the correct
 *      direction for a guard whose failure mode is otherwise invisible.
 *   4. Only with no entity AND no raw body does it return "unknown".
 */
export function extractEventId(payload: unknown, rawBody?: string): string {
  const fallback = () =>
    rawBody === undefined
      ? "unknown"
      : `fingerprint:${crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 32)}`;

  if (!payload || typeof payload !== "object") return fallback();
  const body = payload as Record<string, unknown>;
  const container = body.payload as Record<string, unknown> | undefined;
  if (!container || typeof container !== "object") return fallback();

  for (const key of PREFERRED_ENTITIES) {
    const id = entityIdAt(container, key);
    if (id) return `${key}:${id}`;
  }

  // Any other entity family Razorpay sends.
  for (const key of Object.keys(container)) {
    if ((PREFERRED_ENTITIES as readonly string[]).includes(key)) continue;
    const id = entityIdAt(container, key);
    if (id) return `${key}:${id}`;
  }

  return fallback();
}
