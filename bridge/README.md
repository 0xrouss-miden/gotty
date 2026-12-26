# @gotty/bridge

Fund a Miden Testnet account with USDC from Arc Testnet through Circle xReserve. This private browser package supports direct deposits only. It has no login, wallet picker, storage or React dependency. The [demo](../demo/README.md#fund-account) supplies those pieces and claims the resulting public USDCx note through `@gotty/miden`.

From the repository root, run `npm ci`, `npm run test:bridge` and `npm run pack:bridge`. Install the resulting archive in your app alongside `@miden-sdk/miden-sdk@0.19.2`. Load the bridge when a user opens the funding flow or reconnects with a saved transfer.

## Review and submit

Use the selected EVM address and the connected session’s canonical account ID. Pass the amount as six-decimal ERC-20 base units. One USDC is `1_000_000n`.

```ts
import {
  createArcBridge, parseArcTransfer, prepareArcDeposit,
  type ArcSubmission, type ArcTransfer,
} from '@gotty/bridge';

const bridge = createArcBridge();

export async function review(sender: string, recipient: string, signal: AbortSignal) {
  const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
  return bridge.check(draft, signal);
}

export async function confirm(
  transfer: ArcTransfer, action: 'approve' | 'deposit', host: ArcSubmission,
) {
  return bridge.submit(transfer, action, host);
}

export async function resume(
  json: string, sender: string, recipient: string, signal: AbortSignal,
) {
  const transfer = parseArcTransfer(JSON.parse(json), { sender, recipient });
  return bridge.check(transfer, signal);
}
```

1. Call `review(address, session.id, session.signal)`. Persist the returned `transfer` as JSON under the selected wallet and Miden account. Show both accounts, amount, token, network, spender and fees.
2. On each explicit confirmation, pass the displayed action to `confirm`. An existing allowance can skip approval. Each call checks the action, route, balance and simulation, then requests at most one transaction.
3. Implement `prepareWallet` to check the selected identity, chain and signing requirements. Implement `send` to dispatch the given zero-value call once. A local signer must await `beforeBroadcast(hash)` before sending bytes. A browser wallet returns its transaction hash. Throw `ArcRequestDeclined` only for a definite refusal before dispatch.
4. Implement `save(next, previous)` as an atomic comparison and durable replacement. Reject storage errors and stale records. The package saves an attempt before dispatch and then its hash. Never store signatures, signed transactions or wallet secrets. See the demo’s [record](../demo/src/funding/record.ts) and [wallet adapter](../demo/src/funding/wallet.ts).

## Resume and claim

Reconnect the same wallet and Miden account, then use `resume`. Poll read-only checks with the session signal. Save any recovered hash in `status.transfer` using the same comparison. Never repeat a wallet call on reload or on a timeout.

| Step | What the app should do |
| --- | --- |
| `approve` or `deposit` | Present the next review and wait for consent. |
| `approving` or `depositing` | Check the original transaction. For a missing hash, an allowance can establish readiness or a unique matching event can locate the deposit in the first 1,000 blocks after the checkpoint. Supply the original hash as the third argument to `bridge.check` if needed. |
| `reverted` | Show the confirmed Arc failure and its action. A new attempt requires a fresh review. |
| `attesting` or `delivering` | Wait for Circle’s matching deposit intent and Miden’s inclusion of the exact public P2ID note. |
| `delivered` | Review `session.prepareClaim(status.noteId)`. Match the issuer, amount, visibility and note ID. Authorize separately and follow [Gotty recovery](../sdk/guides/recovery.md) through the exact transaction and block. |

The default client reads the public Arc RPC, Circle’s testnet attestation service and the Miden Testnet RPC. These services receive the relevant public addresses, hashes or note IDs. The client matches Circle’s payload against the Arc event and reads the derived note from Miden. It relies on the configured services and Miden’s mint verification. It does not independently verify Circle signatures. Hosts can supply a viem transport, Miden RPC URL or read callbacks for their infrastructure and tests.

The [pinned deployment](https://github.com/0xMiden/bridge-portal/blob/31921433e04611f9f3fe8ff528bbc0e2b91097d1/docs/arc-testnet.md#deployment-and-protocol) uses Arc chain `5042002`, Miden domain `10007` and issuer `0x4cbdcaffe75f0a317482224dae6436`. The deposit authorizes a maximum Circle fee of zero with empty hook data. Arc gas and Miden claim fees are separate. A testnet reset or deployment change requires reviewing the route and note fixture before updating the package.
