# NEAR Intents inbound funding

Use `@gotty/bridge/near` only with a **Miden mainnet** recipient. The Gotty Testnet demo and Testnet accounts cannot receive these funds. Load the subpath when a user opens the mainnet funding flow or reconnects with an existing receipt.

`nearRoutes` exposes the 22 inbound pairs pinned from the [portal configuration](https://github.com/0xMiden/bridge-portal/blob/31921433e04611f9f3fe8ff528bbc0e2b91097d1/src/config/near/mainnet.json). The source networks are Ethereum, Arbitrum, Base, Polygon, Robinhood Chain, Bitcoin, Solana and NEAR. Each entry identifies the source asset, source precision, Miden faucet and destination precision. Availability and the rate depend on a live 1Click quote.

## Server

Mount this handler at `POST /api/near` behind host authentication and rate limits. Supply the partner credential from a server secret. Keep this import, the credential, private request bodies and receipts out of browser configuration and logs.

```ts
import { createNearHandler } from '@gotty/bridge/near/server';

const apiKey = process.env['NEAR_API_KEY'];
if (!apiKey) throw new Error('Configure NEAR_API_KEY on the server.');

export const POST = createNearHandler({ apiKey });
```

The handler accepts quote, status and deposit notification requests. It derives mainnet assets from the pinned routes and sends only the required fields to 1Click. Client and server verify executable quotes with the official SDK's manager key. The server requires the exact deadline it requested. The client limits the funding window to ten minutes or an earlier provider deadline. Bitcoin uses a one-hour request deadline to allow for mining. Tracking remains available after expiry.

## Review and fund once

Pass the selected source wallet address as `owner.sender`. Set `owner.recipient` to a checksummed `mm1…` address, optionally with the basic wallet suffix `_qr7qqq9wr6w`. The client validates the account with the Miden SDK before requesting a quote and before funding. Abort the session on wallet or recipient changes and on logout. Use a new instance and signal on reconnect.

```ts
import { createNearBridge, type NearOwner, type NearSubmission, type NearTransfer } from '@gotty/bridge/near';

export async function fund(
  owner: NearOwner,
  insert: (draft: NearTransfer) => Promise<void>,
  submission: NearSubmission,
) {
  const bridge = createNearBridge(owner);
  const draft = await bridge.quote({
    route: 'mainnet:near-base-usdc-to-miden-usdcx',
    amount: 5_000_000n,
  }, submission.signal);
  await insert(draft);
  return bridge.submit(draft, submission);
}
```

Use integer source base units. This example requests an executable quote for 5 USDC on Base. A quote allocates a deposit address but cannot spend funds. The host supplies four callbacks.

- **insert** must atomically create the full JSON record under the original owner and `draft.id` (the signed quote hash). Reject an existing ID. Preserve attempted receipts across reloads.
- **approve** receives the verified transfer, immutable wallet plan and signal. Check selected accounts, mainnet, balances, any host funding limits and simulated fees. Show the deposit address, refund address, recipient, assets, amount, output, minimum output, expiry and source costs. The provider rate includes its fee. Format amounts with the route's respective decimals. Return `true` only after explicit user consent.
- **save(next, previous)** must compare the complete stored record with `previous` and replace it with `next` in one durable transaction across tabs. Reject a missing record or conflict. Use the original owner even for late wallet responses. A read followed by a separate write can permit duplicate spending.
- **send(plan, signal, beforeBroadcast, checkDeadline)** must recheck the selected account and network, then call `checkDeadline?.()` immediately before requesting payment. Reject on abort. A local signer must verify the signed transaction, await `beforeBroadcast(hash)`, recheck the signal and wallet, then broadcast once. For a wallet that signs and broadcasts together, return its original hash even if the session changed while waiting. The bridge saves the attempt before calling `send` and retains any late hash.

| Plan family | Wallet operation |
| --- | --- |
| `evm` | Send the exact chain ID, sender, target, calldata and value. ERC-20 deposits call `transfer` directly and need no allowance. |
| `bitcoin` | Pay the quoted destination the exact satoshis. Verify change and fees in the selected mainnet wallet. |
| `solana` | Check the genesis hash. For SOL send lamports. For SPL derive both associated accounts from the owners and mint, create the destination account idempotently and use `transferChecked`. |
| `near` | Sign one mainnet transaction containing the supplied calls in order. The bridge checks token registration via the FastNear mainnet RPC and includes any required storage deposit in the review. The host manages the access key, nonce, block hash and fee balance. |

## Recover after a lost reply

Reload the original record after a failure, even if `submit` threw. Pass the parsed JSON value and the same account pair to `resume`. Never repeat a spending prompt for an attempted record. Check the original status and preserve a recovered hash using the same compare-and-replace callback.

On reconnect, `parse` recognizes the same Miden account with or without the basic wallet suffix. Bitcoin Bech32 and Bech32m addresses can be all lowercase or all uppercase. Base58 addresses are case-sensitive. Keep the original address strings in storage so the receipt still matches its signed quote.

A device clock more than 30 seconds behind the quote prevents a new deposit. The saved receipt and its source hash remain readable. Correct the clock before checking the provider’s latest status.

```ts
import { createNearBridge, type NearOwner, type NearSubmission } from '@gotty/bridge/near';

export async function resume(
  owner: NearOwner,
  storedJsonValue: unknown,
  host: Pick<NearSubmission, 'signal' | 'save'>,
) {
  const bridge = createNearBridge(owner);
  const previous = bridge.parse(storedJsonValue);
  const status = await bridge.check(previous, host.signal);
  if (status.transfer.sourceHash !== previous.sourceHash) {
    await host.save(status.transfer, previous);
  }
  return status;
}
```

`check` is read-only. A missing source hash can be recovered from a single transaction credited to the signed quote during processing or success. If 1Click lists a different source hash or reports a different deposit amount during processing, settlement or refund, `check` returns `attention` and preserves the original receipt. This applies even when the provider reports `SUCCESS` or `REFUNDED`. Use `step` to decide whether a transfer settled. Never replace the saved hash or repeat the payment to resolve a conflict.

When a wallet supplied a hash, `submit` also sends one best-effort indexing hint. `bridge.notify(receipt, signal)` can repeat that hint without another wallet action.

- `deposit` and `expired` apply only to unattempted reviews.
- `pending` means keep the receipt and poll again. For `attention` or conflicting evidence, inspect the original source transaction and contact provider support before taking further action. Never top up an incomplete deposit.
- `refunded` describes a provider-reported source refund. Verify the amount in the source wallet.
- `settled` reports a matching provider success, Miden transaction ID and received amount at or above the reviewed minimum. It does not prove note inclusion, account credit or consumption. Verify delivery separately in the mainnet wallet.
