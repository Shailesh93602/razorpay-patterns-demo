/**
 * idempotency.test.ts
 *
 * `lib/idempotency.ts` is the module every "SETNX idempotency guard" claim in
 * this repo rests on, and it had zero tests. These cover both backends:
 *
 *   - the Redis path (REDIS_URL set) against a REAL Redis, including a
 *     concurrent race, because SETNX's whole value is atomicity and a mock
 *     cannot exhibit it;
 *   - the in-memory fallback (REDIS_URL absent), which is what actually runs
 *     on a Vercel deployment with no Redis configured.
 *
 * Requires a Redis at redis://localhost:6379 (override with TEST_REDIS_URL).
 */

const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379/9";

type IdempotencyModule = typeof import("@/lib/idempotency");

/**
 * Loads a fresh copy of the module.
 *
 * NOTE: `getRedis()` reads `process.env.REDIS_URL` on every call, not at
 * import time, so the env must stay set for as long as the returned module is
 * used — not just across the import. Each describe below owns that window and
 * restores the env in its afterAll.
 */
async function loadModule(redisUrl?: string): Promise<IdempotencyModule> {
  let mod!: IdempotencyModule;
  if (redisUrl === undefined) {
    delete process.env.REDIS_URL;
  } else {
    process.env.REDIS_URL = redisUrl;
  }
  await jest.isolateModulesAsync(async () => {
    mod = await import("@/lib/idempotency");
  });
  return mod;
}

const ORIGINAL_REDIS_URL = process.env.REDIS_URL;

function restoreEnv() {
  if (ORIGINAL_REDIS_URL === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = ORIGINAL_REDIS_URL;
}

function uniqueKey(prefix: string) {
  return `${prefix}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}

// ─── Redis backend ───────────────────────────────────────────────────────────

describe("claimEvent — Redis backend (real Redis)", () => {
  let mod: IdempotencyModule;
  let redis: import("ioredis").default;

  beforeAll(async () => {
    mod = await loadModule(TEST_REDIS_URL);
    const Redis = (await import("ioredis")).default;
    redis = new Redis(TEST_REDIS_URL);
    await redis.flushdb(); // db 9 is a scratch database
  });

  afterAll(async () => {
    await redis.flushdb();
    await redis.quit();
    await mod.disconnectRedis();
    restoreEnv();
  });

  it("returns true on the first claim and false on the second", async () => {
    const key = uniqueKey("first");
    expect(await mod.claimEvent(key)).toBe(true);
    expect(await mod.claimEvent(key)).toBe(false);
  });

  it("grants the claim to EXACTLY ONE of 50 concurrent callers", async () => {
    const key = uniqueKey("race");
    const results = await Promise.all(
      Array.from({ length: 50 }, () => mod.claimEvent(key)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((r) => r === false)).toHaveLength(49);
  });

  it("namespaces keys under `razorpay:` and sets the 24h TTL", async () => {
    const key = uniqueKey("ttl");
    await mod.claimEvent(key);

    expect(await redis.exists(`razorpay:${key}`)).toBe(1);
    const ttl = await redis.ttl(`razorpay:${key}`);
    expect(ttl).toBeGreaterThan(86_000);
    expect(ttl).toBeLessThanOrEqual(mod.IDEMPOTENCY_TTL_SECONDS);
  });

  it("exports a TTL that matches Razorpay's 24h webhook retry window", () => {
    expect(mod.IDEMPOTENCY_TTL_SECONDS).toBe(24 * 60 * 60);
  });

  it("honours a custom TTL", async () => {
    const key = uniqueKey("customttl");
    await mod.claimEvent(key, 60);
    const ttl = await redis.ttl(`razorpay:${key}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it("allows the claim again once the key expires", async () => {
    const key = uniqueKey("expiry");
    expect(await mod.claimEvent(key)).toBe(true);
    expect(await mod.claimEvent(key)).toBe(false);

    await redis.del(`razorpay:${key}`); // simulate TTL expiry
    expect(await mod.claimEvent(key)).toBe(true);
  });

  it("keeps distinct keys independent", async () => {
    const a = uniqueKey("independent-a");
    const b = uniqueKey("independent-b");
    expect(await mod.claimEvent(a)).toBe(true);
    expect(await mod.claimEvent(b)).toBe(true);
  });

  it("the guard is keyed ONLY on the key — a different payload cannot re-claim it", async () => {
    // Callers derive the key from the event's identity, so two deliveries that
    // disagree about the body still collapse to one claim. That is the desired
    // replay-safety: the guard must never be persuaded to run twice by a
    // changed body. (Body integrity is the signature check's job, upstream.)
    const key = uniqueKey("same-key-different-payload");
    expect(await mod.claimEvent(key)).toBe(true);
    expect(await mod.claimEvent(key)).toBe(false);
  });
});

// ─── In-memory fallback ──────────────────────────────────────────────────────

describe("claimEvent — in-memory fallback (no REDIS_URL)", () => {
  let mod: IdempotencyModule;

  beforeAll(async () => {
    mod = await loadModule(undefined);
  });

  afterAll(() => {
    restoreEnv();
  });

  beforeEach(() => {
    mod.__resetMemoryStoreForTests();
  });

  it("still dedupes within a single process", async () => {
    const key = uniqueKey("mem");
    expect(await mod.claimEvent(key)).toBe(true);
    expect(await mod.claimEvent(key)).toBe(false);
  });

  it("grants exactly one claim under concurrency", async () => {
    const key = uniqueKey("mem-race");
    const results = await Promise.all(
      Array.from({ length: 50 }, () => mod.claimEvent(key)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("re-allows a claim once the in-memory TTL has elapsed", async () => {
    const key = uniqueKey("mem-ttl");
    expect(await mod.claimEvent(key, 0)).toBe(true);
    // ttl 0 => expiresAt == now, and the guard requires expiresAt > now.
    expect(await mod.claimEvent(key, 0)).toBe(true);
  });

  it("keeps distinct keys independent", async () => {
    expect(await mod.claimEvent(uniqueKey("mem-a"))).toBe(true);
    expect(await mod.claimEvent(uniqueKey("mem-b"))).toBe(true);
  });

  it("is per-process only — this is NOT a substitute for Redis in production", async () => {
    // Two "instances" = two module registries, mimicking two serverless
    // lambdas. The same event claims successfully in BOTH, so the same
    // webhook would be processed twice. This is the documented degradation,
    // pinned here so the limitation stays visible: a deployment without
    // REDIS_URL does not have the idempotency guarantee this repo advertises.
    const instanceA = await loadModule(undefined);
    const instanceB = await loadModule(undefined);
    const key = uniqueKey("cross-instance");

    expect(await instanceA.claimEvent(key)).toBe(true);
    expect(await instanceB.claimEvent(key)).toBe(true);
  });
});
