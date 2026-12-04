import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createRateLimiter } from "./rate-limit.ts";

describe("rate limiter", () => {
  test("allows up to the per-minute count, then says when to retry", () => {
    let now = 1_000_000;
    const limiter = createRateLimiter({ perMinute: 2, perDay: 100, now: () => now });
    assert.deepEqual(limiter.take("a"), { ok: true });
    assert.deepEqual(limiter.take("a"), { ok: true });
    const refused = limiter.take("a");
    assert.ok("retryAfterSeconds" in refused);
    assert.ok(refused.retryAfterSeconds >= 1 && refused.retryAfterSeconds <= 60);
    now += 61_000;
    assert.deepEqual(limiter.take("a"), { ok: true });
  });

  test("keys are independent", () => {
    const limiter = createRateLimiter({ perMinute: 1, perDay: 100, now: () => 5 });
    assert.equal(limiter.take("a").ok, true);
    assert.equal(limiter.take("b").ok, true);
    assert.equal(limiter.take("a").ok, false);
  });

  test("the daily cap holds across minutes and resets after 24 hours", () => {
    let now = 0;
    const limiter = createRateLimiter({ perMinute: 100, perDay: 3, now: () => now });
    for (let i = 0; i < 3; i += 1) {
      assert.equal(limiter.take("a").ok, true);
      now += 61_000;
    }
    assert.equal(limiter.take("a").ok, false);
    now += 24 * 3600_000;
    assert.equal(limiter.take("a").ok, true);
  });

  test("a global daily cap bounds the total across all keys", () => {
    const limiter = createRateLimiter({ perMinute: 10, perDay: 10, globalPerDay: 2, now: () => 1 });
    assert.equal(limiter.take("a").ok, true);
    assert.equal(limiter.take("b").ok, true);
    assert.equal(limiter.take("c").ok, false);
  });

  test("the number of tracked keys is bounded", () => {
    const limiter = createRateLimiter({ perMinute: 1, perDay: 10, maxKeys: 3, now: () => 1 });
    for (let i = 0; i < 50; i += 1) {
      limiter.take(`k${String(i)}`);
    }
    assert.ok(limiter.size() <= 3);
  });

  test("refuses nonsense settings", () => {
    assert.throws(() => createRateLimiter({ perMinute: 0, perDay: 1 }));
    assert.throws(() => createRateLimiter({ perMinute: 1, perDay: 0 }));
    assert.throws(() => createRateLimiter({ perMinute: 1.5, perDay: 1 }));
  });
});
