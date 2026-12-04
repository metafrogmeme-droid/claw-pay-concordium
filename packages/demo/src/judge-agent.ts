/**
 * The demo agent behind the judge `/try` endpoint: the agent client's normal
 * paying fetch, in two variants. `unlisted` uses the same policy with each
 * provider rule's token id changed, so the seller is no longer on the
 * agent's allowlist.
 */

import {
  ReceiptLog,
  createPayingFetch,
  type ClientConfig,
  type SpendPolicy,
} from "@claw-pay-concordium/agent-client";
import { nodeAgentChain, type NodeClient } from "@claw-pay-concordium/node-adapter";

import type { PolicyVariant, ScenarioFetch } from "./scenario-runner.ts";

/** The same policy with every provider's token id moved, so none matches the seller. */
export function unlistedPolicy(policy: SpendPolicy): SpendPolicy {
  return { ...policy, providers: policy.providers.map((rule) => ({ ...rule, provider: rule.provider + 1n })) };
}

export function judgeFetchFactory(
  config: ClientConfig,
  client: NodeClient,
  log: ReceiptLog,
  options: { fetch?: typeof globalThis.fetch; now?: () => number } = {},
): (variant: PolicyVariant) => ScenarioFetch {
  const make = (policy: SpendPolicy): ScenarioFetch => {
    const payFetch = createPayingFetch({
      policy,
      agent: config.agent,
      sign: config.sign,
      chain: nodeAgentChain(client, policy.vault, config.agent),
      log,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    return (url) => payFetch(url);
  };
  const base = make(config.policy);
  const unlisted = make(unlistedPolicy(config.policy));
  return (variant) => (variant === "base" ? base : unlisted);
}
