# Public judge demo

The demo seller can run in a **public judge mode** on Concordium testnet, so a judge can see the three flows without installing anything. Testnet only, with throwaway keys and test CCD.

## What a judge can do

`GET /try` lists three fixed scenarios. `GET /try/<scenario>` runs one with the demo agent, which pays through its own capped vault:

| Scenario | What happens | Answer |
|---|---|---|
| `within` | The agent pays `/weather` inside its limits. It settles on testnet. | `Allowed: within your limits`, with the transaction hash and a CCDExplorer link. |
| `over` | The agent is asked for the `/premium` price, above its per-payment limit. Nothing is signed. | `Blocked by your rule: over the per-payment limit` |
| `unlisted` | The agent's policy no longer lists this seller as a provider. Nothing is signed. | `Blocked by your rule: provider not on the allowlist` |

The vault also refuses an unlisted provider on chain (`ProviderNotAllowed`, covered by the contract tests). The `unlisted` scenario shows the agent-side check, which fires first.

A judge sends no URL, key or amount. They can only choose among the three scenarios, so the endpoint can't spend more than the demo agent's own caps or reach any other host.

## Turning it on

Add a `publicDemo` block to the seller config. This is the only way the seller may listen on `0.0.0.0` or `::`.

```json
{
  "listen": { "host": "0.0.0.0", "port": 8402 },
  "publicDemo": { "enabled": true, "tryPerMinute": 5, "tryPerDay": 50, "tryGlobalPerDay": 300 }
}
```

The seller then also needs the demo agent's variables (`CLAW_PAY_POLICY_FILE`, `CLAW_PAY_RECEIPT_LOG`, `CLAW_PAY_AGENT_KEY_FILE`). The agent's policy names the seller at its own loopback origin, `http://127.0.0.1:<port>`, because the seller calls itself. Startup fails if `publicDemo` is on without a demo agent.

## Limits

- Per caller (by connection address): `tryPerMinute` and `tryPerDay`. Over the limit gives `429` with `Retry-After`.
- Across all callers: `tryGlobalPerDay`, which bounds the demo sponsor's fee spend and the vault's daily cap.
- One scenario runs at a time. A second request gets `503`.
- The paid routes still need a real `vault-exact` payment signed by an agent. `/try` is the only extra door.
- Answers never include internals. Failures say `Needs your OK: …` with a short code.

Behind a reverse proxy on the same host, all requests reach the seller from loopback. The seller uses the IP in `X-Real-IP` as the caller only when the connection comes from loopback, so each caller keeps its own per-caller limit. The proxy must overwrite that header with the real client address (Caddy: `header_up X-Real-IP {remote_host}`). A direct caller from outside cannot choose its key, because its connection is not from loopback. The limits themselves do not change.

## Not part of this mode

Hosting. This repository doesn't publish the seller or the verifier page. Deploying them is a separate decision for the operator.
