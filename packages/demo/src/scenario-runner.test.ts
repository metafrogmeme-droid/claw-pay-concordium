import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { PaymentRefused } from "@claw-pay-concordium/agent-client";
import { CONCORDIUM_TESTNET } from "@claw-pay-concordium/x402-vault";
import { encodePaymentResponseHeader } from "@x402/core/http";

import { createScenarioRunner, type ScenarioFetch } from "./scenario-runner.ts";

const HASH = "cd".repeat(32);
const ORIGIN = "http://127.0.0.1:8402";

function paid(): Response {
  const header = encodePaymentResponseHeader({ success: true, transaction: HASH, network: CONCORDIUM_TESTNET, payer: "agent" });
  return new Response("body", { status: 200, headers: { "PAYMENT-RESPONSE": header } });
}

describe("scenario runner", () => {
  test("within pays /weather with the normal policy and reads the transaction from the payment response", async () => {
    const calls: { variant: string; url: string }[] = [];
    const runner = createScenarioRunner({
      origin: ORIGIN,
      makeFetch: (variant): ScenarioFetch => (url) => {
        calls.push({ variant, url });
        return Promise.resolve(paid());
      },
    });
    assert.deepEqual(await runner("within"), { kind: "paid", transaction: HASH });
    assert.deepEqual(calls, [{ variant: "base", url: `${ORIGIN}/weather` }]);
  });

  test("over asks for the premium route with the normal policy", async () => {
    const calls: string[] = [];
    const runner = createScenarioRunner({
      origin: ORIGIN,
      makeFetch: (variant) => (url) => {
        calls.push(`${variant} ${url}`);
        return Promise.reject(new PaymentRefused("spend-policy", ["over_per_payment"]));
      },
    });
    assert.deepEqual(await runner("over"), { kind: "refused", layer: "spend-policy", reasons: ["over_per_payment"] });
    assert.deepEqual(calls, [`base ${ORIGIN}/premium`]);
  });

  test("unlisted uses the altered-provider policy on /weather", async () => {
    const calls: string[] = [];
    const runner = createScenarioRunner({
      origin: ORIGIN,
      makeFetch: (variant) => (url) => {
        calls.push(`${variant} ${url}`);
        return Promise.reject(new PaymentRefused("spend-policy", ["provider_mismatch"]));
      },
    });
    assert.equal((await runner("unlisted")).kind, "refused");
    assert.deepEqual(calls, [`unlisted ${ORIGIN}/weather`]);
  });

  test("a failed settlement is reported as a failure with the reason code", async () => {
    const header = encodePaymentResponseHeader({ success: false, errorReason: "dry_run_rejected", transaction: "", network: CONCORDIUM_TESTNET, payer: "agent" });
    const runner = createScenarioRunner({
      origin: ORIGIN,
      makeFetch: () => () => Promise.resolve(new Response("{}", { status: 402, headers: { "PAYMENT-RESPONSE": header } })),
    });
    assert.deepEqual(await runner("within"), { kind: "failed", reason: "dry_run_rejected" });
  });

  test("an unexpected status or a thrown error does not leak details", async () => {
    const odd = createScenarioRunner({ origin: ORIGIN, makeFetch: () => () => Promise.resolve(new Response("x", { status: 500 })) });
    assert.deepEqual(await odd("within"), { kind: "failed", reason: "http_500" });
    const thrown = createScenarioRunner({ origin: ORIGIN, makeFetch: () => () => Promise.reject(new Error("grpc://secret-host failed")) });
    assert.deepEqual(await thrown("within"), { kind: "failed", reason: "request_failed" });
  });

  test("a 200 without a readable payment response is a failure, not a payment", async () => {
    const runner = createScenarioRunner({ origin: ORIGIN, makeFetch: () => () => Promise.resolve(new Response("x", { status: 200 })) });
    assert.deepEqual(await runner("within"), { kind: "failed", reason: "no_payment_response" });
  });
});
