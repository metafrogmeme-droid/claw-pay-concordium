import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";

import { clientKey, createJudgeTry, describeOutcome, type ScenarioOutcome } from "./judge-try.ts";
import { createRateLimiter } from "./rate-limit.ts";

const HASH = "ab".repeat(32);

describe("describeOutcome", () => {
  test("a payment is 'Allowed: within your limits' with an explorer link", () => {
    const result = describeOutcome("within", { kind: "paid", transaction: HASH }, "https://testnet.ccdscan.io");
    assert.equal(result.status, "allowed");
    assert.equal(result.message, "Allowed: within your limits");
    assert.equal(result.transaction, HASH);
    assert.equal(result.explorer, `https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${HASH}`);
  });

  test("refusals use the 'Blocked by your rule: …' wording", () => {
    const over = describeOutcome("over", { kind: "refused", layer: "spend-policy", reasons: ["over_per_payment"] }, "https://x");
    assert.equal(over.status, "blocked");
    assert.equal(over.message, "Blocked by your rule: over the per-payment limit");
    assert.equal(over.transaction, undefined);
    const unlisted = describeOutcome("unlisted", { kind: "refused", layer: "spend-policy", reasons: ["provider_mismatch"] }, "https://x");
    assert.equal(unlisted.message, "Blocked by your rule: provider not on the allowlist");
    const daily = describeOutcome("over", { kind: "refused", layer: "spend-policy", reasons: ["over_daily"] }, "https://x");
    assert.equal(daily.message, "Blocked by your rule: over the daily limit");
  });

  test("an unknown reason code is passed through only if it looks like a code", () => {
    const known = describeOutcome("over", { kind: "refused", layer: "capped-signer", reasons: ["some_new_code"] }, "https://x");
    assert.equal(known.message, "Blocked by your rule: some_new_code");
    const hostile = describeOutcome("over", { kind: "refused", layer: "x", reasons: ["<script>alert(1)</script>"] }, "https://x");
    assert.equal(hostile.message, "Blocked by your rule: refused");
  });

  test("a failure says so without internals and never calls anything safe or a scam", () => {
    const failed = describeOutcome("within", { kind: "failed", reason: "dry_run_rejected" }, "https://x");
    assert.equal(failed.status, "failed");
    assert.match(failed.message, /^Needs your OK: /);
    for (const outcome of [failed, describeOutcome("within", { kind: "paid", transaction: HASH }, "https://x")]) {
      assert.doesNotMatch(JSON.stringify(outcome), /\b(safe|scam)\b/i);
    }
  });
});

describe("judge try endpoint", () => {
  let server: Server;
  let origin: string;
  let runs: string[];
  let outcome: ScenarioOutcome | "throw" | "wait";
  let release: () => void;
  let now = 1_000_000;

  before(async () => {
    const handler = createJudgeTry({
      run: async (scenario) => {
        runs.push(scenario);
        if (outcome === "throw") {
          throw new Error("secret internal detail");
        }
        if (outcome === "wait") {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { kind: "paid", transaction: HASH };
        }
        return outcome;
      },
      limiter: createRateLimiter({ perMinute: 3, perDay: 100, now: () => now }),
      explorerBase: "https://testnet.ccdscan.io",
    });
    server = createServer((request, response) => {
      handler(request, response).then((handled) => {
        if (!handled) {
          response.writeHead(404).end();
        }
      }, () => response.writeHead(500).end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    runs = [];
    outcome = { kind: "paid", transaction: HASH };
    now += 120_000;
  });

  test("/try lists the three scenarios", async () => {
    const response = await fetch(`${origin}/try`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    const body = (await response.json()) as { scenarios: { id: string }[] };
    assert.deepEqual(body.scenarios.map((s) => s.id), ["within", "over", "unlisted"]);
    assert.deepEqual(runs, []);
  });

  test("a scenario runs once and returns the described outcome", async () => {
    const response = await fetch(`${origin}/try/within`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { status: string; message: string; explorer: string };
    assert.equal(body.status, "allowed");
    assert.equal(body.message, "Allowed: within your limits");
    assert.match(body.explorer, /^https:\/\/testnet\.ccdscan\.io\/\?dcount=1&dentity=transaction&dhash=[0-9a-f]{64}$/);
    assert.deepEqual(runs, ["within"]);
  });

  test("a blocked scenario answers 200 with the rule", async () => {
    outcome = { kind: "refused", layer: "spend-policy", reasons: ["over_per_payment"] };
    const response = await fetch(`${origin}/try/over`);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { message: string }).message, "Blocked by your rule: over the per-payment limit");
  });

  test("unknown scenarios are 404 and run nothing; other methods are 405", async () => {
    assert.equal((await fetch(`${origin}/try/drain`)).status, 404);
    assert.equal((await fetch(`${origin}/try/within`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${origin}/weather`)).status, 404);
    assert.deepEqual(runs, []);
  });

  test("rate limited callers get 429 with Retry-After and nothing runs", async () => {
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await fetch(`${origin}/try/within`)).status, 200);
    }
    const refused = await fetch(`${origin}/try/within`);
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers.get("retry-after")) >= 1);
    assert.equal(runs.length, 3);
  });

  test("through a loopback proxy, callers with different X-Real-IP get separate limits", async () => {
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await fetch(`${origin}/try/within`, { headers: { "x-real-ip": "203.0.113.1" } })).status, 200);
    }
    assert.equal((await fetch(`${origin}/try/within`, { headers: { "x-real-ip": "203.0.113.1" } })).status, 429);
    assert.equal((await fetch(`${origin}/try/within`, { headers: { "x-real-ip": "203.0.113.2" } })).status, 200);
  });

  test("an internal error is a bare 500-style answer with no detail", async () => {
    outcome = "throw";
    const response = await fetch(`${origin}/try/within`);
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.doesNotMatch(text, /secret internal detail/);
  });

  test("only one scenario runs at a time", async () => {
    outcome = "wait";
    const first = fetch(`${origin}/try/within`);
    while (runs.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const second = await fetch(`${origin}/try/over`);
    assert.equal(second.status, 503);
    release();
    assert.equal((await first).status, 200);
    assert.deepEqual(runs, ["within"]);
  });
});

describe("clientKey (rate-limit key behind a same-host proxy)", () => {
  const fake = (peer: string | undefined, realIp?: string | string[]): IncomingMessage =>
    ({ socket: { remoteAddress: peer }, headers: realIp === undefined ? {} : { "x-real-ip": realIp } }) as unknown as IncomingMessage;

  test("loopback peer with a valid X-Real-IP uses the forwarded IP", () => {
    assert.equal(clientKey(fake("127.0.0.1", "203.0.113.7")), "203.0.113.7");
    assert.equal(clientKey(fake("::1", "2001:db8::7")), "2001:db8::7");
    assert.equal(clientKey(fake("::ffff:127.0.0.1", " 198.51.100.9 ")), "198.51.100.9");
  });

  test("loopback peer with a missing or invalid X-Real-IP falls back to the peer", () => {
    assert.equal(clientKey(fake("127.0.0.1")), "127.0.0.1");
    assert.equal(clientKey(fake("127.0.0.1", "not-an-ip")), "127.0.0.1");
    assert.equal(clientKey(fake("127.0.0.1", "203.0.113.7, 10.0.0.1")), "127.0.0.1");
    assert.equal(clientKey(fake("127.0.0.1", ["203.0.113.7"])), "127.0.0.1");
  });

  test("a non-loopback peer cannot pick its own key with X-Real-IP", () => {
    assert.equal(clientKey(fake("203.0.113.50", "198.51.100.1")), "203.0.113.50");
    assert.equal(clientKey(fake("2001:db8::50", "198.51.100.1")), "2001:db8::50");
  });

  test("an unknown peer is 'unknown'", () => {
    assert.equal(clientKey(fake(undefined)), "unknown");
  });
});
