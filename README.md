# razorpay-patterns-demo

Runnable reference demo of Razorpay webhook idempotency + retry patterns — the India-accessible mirror of [stripe-payments-demo](https://github.com/Shailesh93602/stripe-payments-demo).

`git clone && npm install && npm test` → **69 tests**. No Razorpay account required: every signature in the suite is an HMAC computed locally with a local secret, which is the identical verification path a real delivery takes. The integration tests do need a Redis on `redis://localhost:6379` (override with `TEST_REDIS_URL`) — asserting an atomic-SETNX guarantee against a mocked Redis would prove nothing.

## Endpoints

- `POST /api/webhook` — Razorpay webhook receiver. Verifies `X-Razorpay-Signature` (HMAC-SHA256 of raw body with webhook secret). SETNX idempotency guard keyed on the event's entity ID — payment/order/subscription/refund first, then **any** other entity family Razorpay sends (invoice, payment_link, settlement, virtual_account, …), then a raw-body fingerprint. 24h TTL matches Razorpay's retry window.
- `POST /api/create-order` — create a Razorpay Order. Request `{ amount (paise), currency, receipt? }`; receipt auto-generated if omitted so double-clicked "Pay" buttons can't create two orders. Exp-backoff retry on 5xx; skips 4xx.
- `POST /api/verify-payment` — client-callback signature verifier. Recomputes HMAC-SHA256(`order_id|payment_id`, key_secret), constant-time compare.
- `GET /api/health` — Redis PING.

## Running locally

```bash
cp .env.example .env
# Fill in RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, REDIS_URL

npm install
npm run dev            # http://localhost:3000
npm test               # 69 tests — needs a Redis on localhost:6379
npm run replay         # fires a signed fake webhook at http://localhost:3000/api/webhook
```

### What the test suite actually proves

Not "the crypto library works" — the guarantees this repo advertises, against the deployed handlers:

- **Signature verification** drives `app/api/webhook/route.ts` with a correctly signed body (200), a **tampered body carrying the original signature** (400), a missing header (400), a wrong secret (400), and a pretty-printed re-serialization of the same JSON (400, while the byte-identical original passes) — that last one is what pins the raw-body discipline.
- **Idempotency** fires 25 identical signed deliveries **concurrently** at a real Redis and asserts exactly one processes; plus a real 86400s TTL, post-expiry reprocessing, and a 50-way race directly on `claimEvent`.
- **`/api/verify-payment`** is tested through the route, including a signature replayed onto a different order, and one signed with the _webhook_ secret instead of `KEY_SECRET` (the most likely wiring mistake, since Razorpay uses two secrets for two trust boundaries).

## The 3 patterns this demo teaches

1. **Webhook idempotency via SETNX**
   - Key: `razorpay:event:{entityType}:{entityId}`, 24h TTL — covers Razorpay's full retry window.
   - Atomic: `SET key '1' EX 86400 NX`. First delivery returns `OK` → run handler. Duplicate returns `nil` → skip.
   - Handler side effects happen exactly once even when transport is at-least-once.
   - **The dedup key must never collide across distinct events.** Razorpay has no top-level `event.id`, so the key is derived from the payload — and a derivation that returns a constant for unrecognised shapes turns the guard into a silent drop: the first such event claims the key and every unrelated one after it is discarded as a "duplicate". The derivation therefore scans _all_ entity families and falls back to a body fingerprint, never a shared literal.
   - **Without `REDIS_URL` the guard degrades to a per-process in-memory Map.** That still dedups within one lambda, but two serverless instances will each process the same webhook. A deployment without Redis does not have this guarantee — check `GET /api/health`, which returns 503 when `REDIS_URL` is unset.

2. **Webhook signature verification**
   - Raw body required — `await request.text()`, NOT `request.json()`. JSON parse + re-stringify reorders keys and breaks HMAC.
   - `crypto.createHmac("sha256", webhookSecret).update(rawBody).digest("hex")` → compare constant-time with `X-Razorpay-Signature`.

3. **Exp-backoff retry that bypasses 4xx**
   - `delay = baseDelayMs * 2^attempt + 0-25% jitter`
   - Retry on 5xx + network errors; skip 4xx because Razorpay will return the same error every time.
   - Jitter prevents thundering herd when multiple failed calls would otherwise retry at the same deterministic offset.

## Deploying to Vercel

1. Push to GitHub.
2. Vercel → Add New → Project → import this repo → Next.js auto-detected.
3. Add env vars (Production):
   - `RAZORPAY_KEY_ID` — `rzp_test_...` from Razorpay Dashboard → Settings → API Keys
   - `RAZORPAY_KEY_SECRET` — one-time display when you generate the key pair
   - `NEXT_PUBLIC_RAZORPAY_KEY_ID` — same value as `RAZORPAY_KEY_ID`; the `/demo` page's Checkout.js modal needs it in the browser and shows an error box without it
   - `REDIS_URL` — Vercel Upstash integration at <https://vercel.com/integrations/upstash>. **Required for the idempotency guarantee** — without it the guard silently falls back to a per-process in-memory Map and `GET /api/health` returns 503
   - `RAZORPAY_WEBHOOK_SECRET` — set after first deploy (see step 5)
4. Deploy; note the URL.
5. Razorpay Dashboard → Settings → Webhooks → Add New Webhook:
   - URL: `https://<your-vercel-url>/api/webhook`
   - Secret: click "Generate" — Razorpay creates a random string. Copy it. Set on Vercel as `RAZORPAY_WEBHOOK_SECRET` → redeploy.
   - Active events: `payment.captured`, `payment.failed`, `order.paid`, `refund.processed` (add more as needed).
6. Send a test event from Razorpay Dashboard → Webhooks → your endpoint → "Send test". Check Vercel function logs for `ok: true, duplicate: false, eventId: payment:pay_xxx`. Click "Send test" again — second call should log `duplicate: true`.

## Relation to stripe-payments-demo

Same idempotency + retry architecture. Only the signing scheme differs:

| Aspect           | Stripe                                                           | Razorpay                                                           |
| ---------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| Signature header | `Stripe-Signature: t=timestamp,v1=sig`                           | `X-Razorpay-Signature: <hex>`                                      |
| HMAC input       | `{timestamp}.{rawBody}`                                          | `{rawBody}`                                                        |
| Signature lib    | `stripe.webhooks.constructEvent`                                 | hand-roll `crypto.createHmac`                                      |
| Event ID         | `event.id` (top-level)                                           | derived from `payload.<entity>.entity.id`, else a body fingerprint |
| Retry window     | up to ~3 days (live mode)                                        | 24 hours                                                           |
| TTL for SETNX    | 86400 — a _bounded_ window, shorter than Stripe's retry schedule | 86400 — matches the retry window exactly                           |

The TTL row is the one asymmetry worth knowing: on Razorpay the 24h TTL genuinely covers the whole retry window, so the dedup guarantee holds end-to-end. On Stripe it does not, and a retry arriving after expiry is reprocessed.

## License

MIT. This is a portable pattern reference — copy, fork, adapt.
