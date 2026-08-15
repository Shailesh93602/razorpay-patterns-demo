# CLAUDE.md — razorpay-patterns-demo

## Project overview

India-accessible mirror of `stripe-payments-demo`. Ships the same idempotency + retry pattern against Razorpay's webhook signing scheme. Required because Stripe is invite-only in India and the owner needs a live-testable payments demo for recruiter-facing portfolios.

See `drafts/RAZORPAY_PLAN.md` in portfolio_next for the multi-phase integration plan (this demo is Phase 1; Phases 2-3 integrate Razorpay into KhataGO + EduScale as real billing).

## Stack

Next.js 16 (App Router, nodejs runtime), TypeScript, `razorpay` SDK v2, ioredis, Jest + ts-jest + supertest, Prettier + ESLint. Deploys on Vercel.

## Key commands

```bash
npm install
npm run dev              # http://localhost:3000
npm run build
npm run start
npm test                 # 69 tests — REQUIRES a real Redis on localhost:6379
npm run type-check
npm run lint
npm run format / format:check
npm run replay           # fires a signed fake webhook twice — demonstrates idempotency locally
```

## Architecture

```
app/
  api/
    webhook/route.ts        POST — verify X-Razorpay-Signature, SETNX idempotency, dispatch
    create-order/route.ts   POST — razorpay.orders.create with receipt + exp-backoff retry
    verify-payment/route.ts POST — HMAC-SHA256(order_id|payment_id, KEY_SECRET) client-callback gate
    health/route.ts         GET  — Redis PING; 503 when REDIS_URL is unset
  layout.tsx                minimal shell (no Tailwind — reads fast as a recruiter reference)
  page.tsx                  static landing page with sequence diagram + pattern explanation
  demo/                     interactive Checkout.js flow (needs NEXT_PUBLIC_RAZORPAY_KEY_ID)

There is no `app/api/order/route.ts` and no `app/api/simulate-payment/` — earlier
docs listed both, and quality.md still has a "P0" about reconciling `/api/order`
with `/api/create-order`. Neither route exists; that P0 is about nothing.

lib/
  razorpay.ts               lazy client + verifyWebhookSignature + extractEventId
  idempotency.ts            SETNX guard with 24h TTL (matches Razorpay retry window)
  retry.ts                  exp-backoff + jitter + skip-4xx
```

## The three patterns this demo teaches

1. **Webhook idempotency via SETNX** on `razorpay:event:{entityType}:{id}` with 24h TTL (Razorpay retries webhooks for 24 hours on non-2xx).
   - `extractEventId` checks payment/order/subscription/refund first, then **any** other entity family in the payload, then falls back to a SHA-256 fingerprint of the raw body. It previously only knew those four and returned the literal `"unknown"` for everything else — so every invoice / payment_link / settlement / virtual_account event shared one dedup key and all but the first in a 24h window were silently dropped. Never let this function return a constant.
   - **No `REDIS_URL` ⇒ no guarantee.** `lib/idempotency.ts` falls back to a per-process in-memory Map, which two serverless instances do not share. Tested and pinned in `__tests__/idempotency.test.ts`.
2. **Signature verification** with hand-rolled HMAC-SHA256 of the raw body — Razorpay doesn't ship a `constructEvent` helper like Stripe does. `await request.text()` is non-negotiable (JSON.parse reorders keys and breaks HMAC).
3. **Exp-backoff retry with 4xx skip** — retry 5xx + network; 4xx (declined, invalid amount, duplicate receipt) fails fast because Razorpay returns the same error every time.

## Differences from stripe-payments-demo

| Aspect           | Stripe                           | Razorpay                                        |
| ---------------- | -------------------------------- | ----------------------------------------------- |
| Signature header | `Stripe-Signature: t=ts,v1=sig`  | `X-Razorpay-Signature: <hex>`                   |
| HMAC input       | `{timestamp}.{rawBody}`          | `{rawBody}` only                                |
| Helper           | `stripe.webhooks.constructEvent` | hand-rolled `crypto.createHmac`                 |
| Event ID         | `event.id` top-level             | derived from `payload.payment.entity.id` (etc.) |
| Retry window     | 7 days                           | 24 hours                                        |

Shared helpers (`lib/idempotency.ts`, `lib/retry.ts`) are semantically identical — copy-paste with minor tweaks.

## Env vars

| Variable                  | Required      | Purpose                                                             |
| ------------------------- | ------------- | ------------------------------------------------------------------- |
| `RAZORPAY_KEY_ID`         | Yes           | `rzp_test_...` from Razorpay Dashboard → Settings → API Keys        |
| `RAZORPAY_KEY_SECRET`     | Yes           | One-time-displayed secret that pairs with the Key ID                |
| `RAZORPAY_WEBHOOK_SECRET` | Yes (runtime) | Razorpay Dashboard → Settings → Webhooks → your endpoint → Generate |
| `REDIS_URL`               | Yes           | Upstash on Vercel; any redis:// URL locally                         |

## Deployment

Vercel → Next.js preset auto-detects. No custom `functions.runtime` block in `vercel.json` — runtime is set per-route via `export const runtime = "nodejs"`.

After first deploy: create the Razorpay webhook in the dashboard pointing at `https://<deployed-url>/api/webhook`, copy the signing secret back as `RAZORPAY_WEBHOOK_SECRET` env var, redeploy once, send test webhook twice from the dashboard → second call logs `duplicate: true`.

## Related

- Parent portfolio: `/Users/shaileshchaudhary/Desktop/Coding/portfolio_next/CLAUDE.md`
- Sister repo: `/Users/shaileshchaudhary/Desktop/Coding/stripe-payments-demo/CLAUDE.md`
- Integration target (Phase 2): `/Users/shaileshchaudhary/Desktop/Coding/KhataGO/CLAUDE.md`
- Integration target (Phase 3): `/Users/shaileshchaudhary/Desktop/Coding/EduScale/CLAUDE.md`
