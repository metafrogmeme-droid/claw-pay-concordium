/**
 * Runs the judge scenarios (see judge-try.ts) with the demo agent, against
 * this seller's own origin. The three scenarios are fixed here; nothing the
 * caller sends reaches the URL or the policy.
 */

import { PaymentRefused } from "@claw-pay-concordium/agent-client";
import { decodePaymentResponseHeader } from "@x402/core/http";

import type { Scenario, ScenarioOutcome } from "./judge-try.ts";

/** `base` is the agent's normal policy. `unlisted` is the same policy with the provider rule changed so the seller is not on the allowlist. */
export type PolicyVariant = "base" | "unlisted";

export type ScenarioFetch = (url: string) => Promise<Response>;

export interface ScenarioRunnerOptions {
  /** This seller's own origin, for example http://127.0.0.1:8402. */
  origin: string;
  makeFetch: (variant: PolicyVariant) => ScenarioFetch;
}

const PLAN: Record<Scenario, { path: string; variant: PolicyVariant }> = {
  within: { path: "/weather", variant: "base" },
  over: { path: "/premium", variant: "base" },
  unlisted: { path: "/weather", variant: "unlisted" },
};

const CODE = /^[a-z][a-z0-9_]{0,63}$/;

export function createScenarioRunner(options: ScenarioRunnerOptions): (scenario: Scenario) => Promise<ScenarioOutcome> {
  return async (scenario) => {
    const { path, variant } = PLAN[scenario];
    let response: Response;
    try {
      response = await options.makeFetch(variant)(`${options.origin}${path}`);
    } catch (error) {
      if (error instanceof PaymentRefused) {
        return { kind: "refused", layer: error.layer, reasons: error.reasons };
      }
      return { kind: "failed", reason: "request_failed" };
    }
    const header = response.headers.get("PAYMENT-RESPONSE");
    let settled: ReturnType<typeof decodePaymentResponseHeader> | undefined;
    try {
      settled = header === null ? undefined : decodePaymentResponseHeader(header);
    } catch {
      settled = undefined;
    }
    if (settled !== undefined && !settled.success) {
      const reason = settled.errorReason ?? "";
      return { kind: "failed", reason: CODE.test(reason) ? reason : "settlement_failed" };
    }
    if (!response.ok) {
      return { kind: "failed", reason: `http_${String(response.status)}` };
    }
    if (settled === undefined || settled.transaction === "") {
      return { kind: "failed", reason: "no_payment_response" };
    }
    return { kind: "paid", transaction: settled.transaction };
  };
}
