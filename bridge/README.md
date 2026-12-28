# @gotty/bridge

Use this private workspace to fund Miden accounts. The host owns authentication, wallet selection, consent and durable storage. The package builds provider calls and checks the original transfer. It has no React dependency.

| Provider | Source | Miden destination |
| --- | --- | --- |
| Circle xReserve | Arc Testnet USDC | Testnet USDCx |
| [Circle CCTP and xReserve](./CCTP.md) | Ethereum Sepolia, Base Sepolia or Arbitrum Sepolia USDC | Testnet USDCx |
| [Agglayer](#agglayer) | Sepolia ETH or test USDC | Testnet ETH or USDC |
| [Epoch Fast](./EPOCH.md) | Sepolia test USDC, DAI, USDT or WBTC | Matching Testnet asset, subject to a quote |
| [NEAR Intents](./NEAR.md) | 22 mainnet pairs on eight source networks | Mainnet only, through `@gotty/bridge/near` |

The Dynamic demo in the Gotty repository uses all ten enabled Testnet receive routes. The separate NEAR entry point requires a server credential and a mainnet wallet integration. The package does not support outbound transfers.

From the repository root, run `npm ci`, `npm run test:bridge` and `npm run pack:bridge`. Install the resulting archive in your app alongside `@miden-sdk/miden-sdk@0.19.2`. Load the bridge when someone opens funding or reconnects with a saved transfer.

## Review a Testnet deposit

Choose a route from `testnetRoutes`. Use the selected EVM address, the session’s canonical Miden account ID and an integer amount in source base units. This example starts with one USDC on Arc.

```ts
import {
  directArc, fundingProvider, type FundingAction, type FundingRecord, type FundingSubmission,
} from '@gotty/bridge';

export async function review(sender: string, recipient: string, signal: AbortSignal) {
  const route = directArc.id;
  const provider = await fundingProvider(route);
  const draft = await provider.quote({ route, sender, recipient, amount: 1_000_000n }, signal);
  return provider.check(draft, signal);
}

export async function confirm(record: FundingRecord, action: FundingAction, host: FundingSubmission) {
  return (await fundingProvider(record.route)).submit(record, action, host);
}

export async function resume(json: string, sender: string, recipient: string, signal: AbortSignal) {
  const saved = JSON.parse(json);
  const provider = await fundingProvider(saved.route);
  const record = provider.parse(saved, { sender, recipient });
  return provider.check(record, signal);
}
```

1. Call `review(address, session.id, session.signal)`. Show both accounts, token contract, network, spender, destination issuer, amount and all quote details. Derive display units from the selected route. Insert the returned `transfer` as JSON under the selected account pair, rejecting any existing record.
2. On each explicit confirmation, pass the displayed action to `confirm`. An existing allowance can skip approval. For Epoch, the solver submission is a separate action after registration.
3. Implement `prepareWallet(sender, signal, call, checkDeadline)` to check the selected identity, chain and signing requirements. Call `checkDeadline?.()` after gas review and before prompting for a network change, code or passkey. Abort on account change or logout.
4. Implement `send(call, signal, beforeBroadcast, checkDeadline)` to dispatch the given call once, including its exact native value. After any asynchronous wallet checks, call `checkDeadline?.()` immediately before opening the transaction prompt. A browser wallet returns its transaction hash. A local signer must await `beforeBroadcast(hash)` before sending bytes. Throw `WalletRequestDeclinedError` only when you know nothing was sent.
5. Implement `save(next, previous)` as an atomic comparison and durable replacement. Reject storage errors and stale records. The package saves an attempt before dispatch and then its hash. Never store wallet signatures, signed transactions or secrets.

If the wallet adjusts an approval cap, the provider checks the token, spender and resulting allowance before offering the next step.

## Resume and claim

Treat `record.state` as opaque. Use `provider.evidence(record)` for the saved approval and deposit hashes. For CCTP, `forwardingFee` gives the extra USDC fee in source base units, excluding gas. The saved `details` show the quoted fee and total even during an outage. A deposit attempt can exist before a wallet returns a hash. Only `check` can verify delivery.

The providers recheck the required action after saving the attempt and after recording a local signature’s hash. Both Circle routes verify that Arc still maps USDC to the reviewed Miden issuer. CCTP also checks its fee, forwarding availability and quote expiry. Agglayer rechecks the token and gas balances. Epoch checks the Compact deadline against Sepolia time and verifies the source token balance before funding. If a check fails, reload the saved record. An unsent attempt can return to review, while a saved hash stays with the original transfer.

Reconnect the same wallet and Miden account, then use `resume`. Poll read-only checks with the session signal. Save any changed `status.transfer` using the same comparison, including recovered hashes and scan progress. Never repeat a wallet call or solver submission on reload or on a timeout.

On Arc and Agglayer, save a recovered approval or reset hash while the step is still `pending`. The next check reads the live allowance. The direct Arc API calls this intermediate step `checkingAllowance`.

| Step | Host action |
| --- | --- |
| `reset`, `approve`, `deposit` | Present the next transaction and wait for consent. |
| `pending` | Check the original attempt. If `recoverHash` is set, pass the confirmed source hash or a confirmed speed-up as the third argument to `check`. An included hash cannot be replaced. |
| `expired`, `reverted` | Explain why funding stopped. A new attempt requires a fresh review. Check any remaining allowance. |
| `disable`, `allocate`, `recover`, `resumeRecovery`, `withdraw`, `refunded` | Follow the [Epoch recovery procedure](./EPOCH.md#resume-and-recover). |
| `settled` | The provider reports a payment. Verify `status.midenTxId` on Miden and review received notes separately. |
| `delivered` | The note was included at `status.block`. Review `session.prepareClaim(status.noteId, { faucetId: route.faucetId })`. Match public visibility, issuer, output and exact note ID. Authorize separately and use the operation handle to verify the exact claim transaction and block. |

## Direct Circle xReserve

The [pinned deployment](https://github.com/0xMiden/bridge-portal/blob/31921433e04611f9f3fe8ff528bbc0e2b91097d1/docs/arc-testnet.md#deployment-and-protocol) uses Arc chain `5042002`, Miden domain `10007` and issuer `0x4cbdcaffe75f0a317482224dae6436`. The deposit authorizes a maximum Circle fee of zero with empty hook data. Arc gas and Miden claim fees are separate.

A unique matching event within 1,000 blocks can recover a missing Arc deposit hash. If a hash is already saved, automatic recovery requires a pending original from the same sender with the same nonce as the confirmed replacement. If the RPC lost the original, check the wallet and enter the confirmed replacement hash explicitly. The default client matches Circle’s payload against the Arc event and reads the derived public P2ID note from Miden. It relies on the configured services and Miden’s mint verification.

When switching between `createArcBridge` and the funding provider, use `parseArcTransfer` for the direct API and `provider.parse` for the provider. Both readers preserve pending approvals and deposits with or without a hash. They accept the original flat format and the newer format with checkpoints under `state`. They reject records that mix the two.

When two identical deposits could share a search window, pass `{ discoverArcDeposits: false }` to `fundingProvider`. The client then requires a saved or manually supplied transaction hash. The demo does this after restoring a deposit and when the same account pair has an archived Arc transfer of the same amount. It holds a Web Lock until each wallet reply has been saved so another tab cannot archive an open request.

## Agglayer

The Sepolia bridge accepts native ETH and an 18-decimal test USDC. Miden uses eight decimals for both. Amounts with more than eight fractional digits are rejected. The adapter verifies the source call and exit event, scans Miden from a checkpoint taken before deposit, matches the claim’s index, path and leaf, and checks consumption and inclusion of the exact resulting mint note. A missing hash needs the original Sepolia transaction from your wallet.

If you supply a custom `scan` callback, start at `from` inclusive. Return the first block still to check in `from`, keeping the earliest unresolved claim in range. For a confirmed mint, return both `noteId` and its inclusion `block`. A stale cursor or incomplete mint leaves the saved checkpoint unchanged.

Public services receive addresses, transfer details, hashes or note IDs as required for the selected route. You can inject a per-chain viem transport, Miden RPC URL and read callbacks through `FundingServices`. The transport callback receives the read-only `FundingChain` from the route catalog. Import both types from `@gotty/bridge`.

The provider captures these options when you create it. Create a new provider to change the network or deposit discovery policy. A network reset or contract change requires reviewing the pinned routes and fixtures.
