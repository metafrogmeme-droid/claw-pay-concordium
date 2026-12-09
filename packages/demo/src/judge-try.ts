/**
 * The public "try it" endpoint of the demo seller, for judges.
 *
 * `GET /try` lists three scenarios and `GET /try/<scenario>` runs one with
 * the demo agent, which pays through its own capped testnet vault:
 *
 * - `within`: a payment inside the limits. It settles on testnet.
 * - `over`: a price above the agent's per-payment limit. It is blocked
 *   before anything is signed.
 * - `unlisted`: an offer from a provider that is not on the allowlist. It
 *   is blocked before anything is signed.
 *
 * Judges choose only among these fixed scenarios. They send no URL, key or
 * amount, so this endpoint can't be used to spend more than the demo agent's
 * own caps or to reach any other host. Each caller is rate limited, the
 * total is capped per day, and one scenario runs at a time.
 *
 * Answers use only the wording "Allowed: within your limits",
 * "Blocked by your rule: …" and "Needs your OK: …".
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";

import type { RateLimiter } from "./rate-limit.ts";

export const SCENARIOS = ["within", "over", "unlisted"] as const;
export type Scenario = (typeof SCENARIOS)[number];

export type ScenarioOutcome =
  | { kind: "paid"; transaction: string }
  | { kind: "refused"; layer: string; reasons: readonly string[] }
  | { kind: "failed"; reason: string };

export interface ScenarioResult {
  scenario: Scenario;
  status: "allowed" | "blocked" | "failed";
  message: string;
  transaction?: string;
  explorer?: string;
}

const DESCRIPTIONS: Record<Scenario, string> = {
  within: "The agent pays a verified provider a price inside its limits.",
  over: "The agent is asked for more than its per-payment limit.",
  unlisted: "The agent is offered a provider that is not on its allowlist.",
};

const REASON_TEXT: Record<string, string> = {
  over_per_payment: "over the per-payment limit",
  over_daily: "over the daily limit",
  provider_mismatch: "provider not on the allowlist",
  payto_mismatch: "payee does not match the allowlisted provider",
  unknown_origin: "origin not on the allowlist",
  fee_payer_not_trusted: "fee payer not trusted",
  timeout_too_long: "timeout longer than allowed",
  no_vault_exact_offer: "no vault-exact offer",
};

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const TX_HASH = /^[0-9a-f]{64}$/;

function reasonText(reasons: readonly string[]): string {
  const first = reasons[0];
  if (first === undefined) {
    return "refused";
  }
  return REASON_TEXT[first] ?? (CODE.test(first) ? first : "refused");
}

/** Turn what the agent did into the judge-facing answer. */
export function describeOutcome(scenario: Scenario, outcome: ScenarioOutcome, explorerBase: string): ScenarioResult {
  if (outcome.kind === "paid") {
    if (!TX_HASH.test(outcome.transaction)) {
      return { scenario, status: "failed", message: "Needs your OK: the payment result could not be read" };
    }
    return {
      scenario,
      status: "allowed",
      message: "Allowed: within your limits",
      transaction: outcome.transaction,
      explorer: `${explorerBase.replace(/\/+$/, "")}/?dcount=1&dentity=transaction&dhash=${outcome.transaction}`,
    };
  }
  if (outcome.kind === "refused") {
    return { scenario, status: "blocked", message: `Blocked by your rule: ${reasonText(outcome.reasons)}` };
  }
  return { scenario, status: "failed", message: `Needs your OK: the payment did not settle (${CODE.test(outcome.reason) ? outcome.reason : "error"})` };
}

function isLoopback(address: string | undefined): boolean {
  if (address === undefined) {
    return false;
  }
  const plain = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return plain === "::1" || plain.startsWith("127.");
}

/**
 * The rate-limit key for a caller. Behind a reverse proxy on the same host
 * (for example Caddy on 127.0.0.1) every request arrives from loopback, so all
 * callers would share one bucket. When, and only when, the TCP peer is
 * loopback, a single valid IP in `X-Real-IP` is used instead. The proxy must
 * overwrite that header (`header_up X-Real-IP {remote_host}`). A direct caller
 * from outside is never loopback, so it cannot pick its own key.
 */
export function clientKey(request: IncomingMessage): string {
  const peer = request.socket.remoteAddress;
  const forwarded = request.headers["x-real-ip"];
  if (isLoopback(peer) && typeof forwarded === "string") {
    const candidate = forwarded.trim();
    if (isIP(candidate) !== 0) {
      return candidate;
    }
  }
  return peer ?? "unknown";
}

export interface JudgeTryOptions {
  run: (scenario: Scenario) => Promise<ScenarioOutcome>;
  limiter: RateLimiter;
  /** For example https://testnet.ccdscan.io */
  explorerBase: string;
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response
    .writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store", ...headers })
    .end(JSON.stringify(body));
}

function isScenario(value: string): value is Scenario {
  return (SCENARIOS as readonly string[]).includes(value);
}

/**
 * Returns a handler that answers `/try…` and returns true, or returns false
 * for any other path so the seller can carry on.
 */
export function createJudgeTry(options: JudgeTryOptions): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  let busy = false;
  return async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path !== "/try" && !path.startsWith("/try/")) {
      return false;
    }
    if (request.method === "OPTIONS") {
      response.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET" }).end();
      return true;
    }
    if (request.method !== "GET") {
      send(response, 405, { error: "method_not_allowed" });
      return true;
    }
    if (path === "/try" || path === "/try/") {
      send(response, 200, { scenarios: SCENARIOS.map((id) => ({ id, path: `/try/${id}`, description: DESCRIPTIONS[id] })) });
      return true;
    }
    const id = path.slice("/try/".length);
    if (!isScenario(id)) {
      send(response, 404, { error: "not_found" });
      return true;
    }
    const taken = options.limiter.take(clientKey(request));
    if (!taken.ok) {
      send(response, 429, { error: "rate_limited" }, { "retry-after": String(taken.retryAfterSeconds) });
      return true;
    }
    if (busy) {
      send(response, 503, { error: "busy" }, { "retry-after": "5" });
      return true;
    }
    busy = true;
    try {
      const outcome = await options.run(id);
      send(response, 200, describeOutcome(id, outcome, options.explorerBase));
    } catch {
      send(response, 502, { error: "scenario_failed" });
    } finally {
      busy = false;
    }
    return true;
  };
}
