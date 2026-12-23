# Private swaps

[SDK quickstart](../README.md)

- [Create a private swap offer](#create-a-private-swap-offer)
- [Recover the return on another device](#recover-the-return-on-another-device)
- [Restore a signed creation](#restore-a-signed-creation)
- [Accept a private swap offer](#accept-a-private-swap-offer)

## Create a private swap offer

A funded Gotty account can offer one fungible asset for an exact amount of another. Anyone who receives the private offer file can fill the entire order at that price. Once the creation transaction lands, the offered funds stay in the standard SWAP until it is filled. The approval's expiry block applies to creating the offer. [Miden SWAP script](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/asm/standards/notes/swap.masm)

```ts
const review = await session.prepareSwapOffer({
  signal: screen.signal,
  offer: { faucetId: session.tokenId, amount: 1_000n }, // 0.001 testnet USDCx
  request: { faucetId: otherFaucetId, amount: 1n },
  confirmDisclosure: (details, signal) => ui.confirmOfferDisclosure(details, signal),
  saveOfferFiles: (files, signal) => storage.saveMakerBackup(files, signal),
})

if (await ui.confirmOffer(review)) {
  await session.authorize(review.id)
} else {
  session.cancelReview(review.id)
}
```

`ui` and `storage` belong to the host app. Show both issuers, integer amounts, maker address, fee and approval expiry. `review.id` identifies the Guardian proposal. `review.noteId` identifies the Miden offer that the taker will fill. The SDK builds the standard SWAP, checks the maker's P2ID return, vault and fee, and verifies that the transaction preserves the account code and signer policy. The selected EVM wallet and Guardian authorize the creation. A Guardian operator can apply its own policy to the `swap_offer` proposal type. [Guardian custom proposal API](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/README.md#custom-proposal-types)

The host can pass an optional `signal` to `prepareSwapOffer`, `restoreSwapOffer`, `prepareSwapFill` and `importSwapReturn`. In these examples `screen` is an `AbortController` for the current action. Abort it when closing the screen to stop further work and invalidate the review. An in-flight lookup or import can finish before the local store is available again. Cancellation cannot recover assets already locked in a funded SWAP.

The disclosure covers the configured services. Guardian receives a signed summary containing the **full private offer**, including its serial, price and return conditions. Miden's validators can decrypt the transaction inputs. In remote mode the prover receives the witness. Until the maker authorizes a new offer, its review stays on the device.

`saveOfferFiles` receives the original `offerFile`, `returnFile`, maker and proposal IDs, offer note ID and terms. Resolve only after **both files** are saved. A failed save stops before a spend signature or proposal write. Key the save by proposal ID so resuming the same review can reuse the backup. Persist the operation handle via `onOperationUpdate` alongside the backup. After confirming inclusion, deliver **only the offer file and its original note ID** through the chosen private channel. The maker keeps the backup. The Reown and Privy example lets the maker download and verify a portable copy. [Runnable example](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#try-a-private-swap)

When sharing from a reopened backup, first use `importSwapReturn` to validate the files and establish that the funded offer is still awaiting a fill. Then call `await session.verifySwapOfferCreation(savedHandle, backup.noteId)` with the user's permission. This makes one authenticated Guardian lookup by account and nonce. It checks locally that the canonical creation with that proposal ID funded that exact offer. Enable the taker download only when the check returns `true`. Two offers from the same maker can request the same payment.

### Recover the return on another device

Open the same EVM-backed Miden account on the new device and load the maker's backup. A return's final ID includes the taker who filled the offer. The two saved files let the maker find that ID without contacting the taker.

```ts
let returnFaucetId: string | undefined
const result = await session.importSwapReturn({
  signal: screen.signal,
  noteId: backup.noteId,
  offerFile: backup.offerFile,
  returnFile: backup.returnFile,
  confirmDisclosure: (details, signal) => {
    returnFaucetId = details.expectedAsset.faucetId
    return ui.confirmReturnLookup(details, signal)
  },
})

if (result.status === 'imported' && returnFaucetId) {
  const claim = await session.prepareClaim(result.noteId, {
    faucetId: returnFaucetId,
    confirmDisclosure: (details, signal) => ui.confirmClaimDisclosure(details, signal),
  })
  if (await ui.confirmClaim(claim)) await session.authorize(claim.id)
  else session.cancelReview(claim.id)
}
```

The lookup checks the original pair of files against the connected maker and offer ID. Its disclosure gives the app both legs decoded from those files in `offeredAsset` and `expectedAsset`. With consent, the SDK asks the RPC for the offer, a 16-bit nullifier prefix and the maker's note tag at the reported fill block. It reconstructs the return from the actual sender, verifies its inclusion and imports a unique matching P2ID. This lookup uses the RPC's index coverage. The claim has its own approval, fee and receipt.

| Result | What the app can show |
| --- | --- |
| `awaiting-offer` | The RPC has yet to report the original offer. |
| `awaiting-fill` | The offer was included and the RPC has yet to report its consumption. |
| `unresolved` | The RPC reported the block that consumed the offer, but its results did not identify one authenticated return. Keep the backup for another lookup. |
| `imported` | The returned note ID is available for a claim. |
| `consumed` | The matching return note was already consumed. |

### Restore a signed creation

If Guardian stored the maker's signature but the original browser closed before Guardian acknowledged a candidate, a new device can present the same creation review. Supply the complete maker backup and its original operation handle with `approvalExpiresAt` and no `txId`. Gotty verifies the two note files and their human-readable terms before asking for permission to contact Guardian. It then fetches the selected proposal, rebuilds the signed summary and verifies the recorded wallet signature. Continuing uses that signature. Aborting before the acknowledgment request leaves the device stops that request. If an acknowledgment may already have reached Guardian or the operation has a transaction ID, check the original handle with `getOperationStatus`. [Status and receipts](./recovery.md#recover-an-operation-after-a-reload)

```ts
const restored = await session.restoreSwapOffer({
  signal: screen.signal,
  operation: savedHandle,
  files: backup,
  confirmDisclosure: (details, signal) => ui.confirmOfferDisclosure(details, signal),
})
if (await ui.confirmContinue(restored)) await session.authorize(restored.id)
else session.cancelReview(restored.id)
```

## Accept a private swap offer

`session.prepareSwapFill` accepts a standard Miden `SWAP` with two distinct fungible issuers and a private P2ID return to the maker. Supply the original offer ID from the maker or order and the binary Miden note file. Both a complete note with proof and a file containing its private details are supported. The maker keeps the expected return note details generated when creating the offer. [Miden SWAP and return note](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/src/note/swap.rs#L189-L196)

```ts
const review = await session.prepareSwapFill({
  signal: screen.signal,
  noteId: order.noteId,
  noteBytes: new Uint8Array(await offerFile.arrayBuffer()),
  confirmDisclosure(details, signal) {
    // Both amounts are bigint in their respective issuers' base units.
    if (details.pay.faucetId !== order.pay.faucetId || details.pay.amount !== order.pay.amount ||
        details.receive.faucetId !== order.receive.faucetId || details.receive.amount !== order.receive.amount) {
      return false
    }
    return ui.confirmPrivateSwapData(details, signal)
  },
})

// Show the maker, both issuers and amounts, the return note ID, and the native fee.
if (await ui.confirmSwap(review)) {
  await session.authorize(review.id)
} else {
  session.cancelReview(review.id)
}
```

The disclosure callback runs before the SDK looks up or imports this offer. Show the host origin, selected account and services in that prompt. On consent the RPC receives the original note ID and sync queries. The SDK checks inclusion against its block and verifies the return recipient against the maker. To reuse an earlier draft it filters Guardian's proposal list locally and verifies only a matching draft. For a new proposal, Guardian receives the full input note when the wallet approves publication. If the host selected remote proving, the prover then receives the witness. Miden RPC submits the proof with encrypted inputs for the validators. The public SWAP tag reveals a prefix of each issuer. [SWAP tag](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/src/note/swap.rs#L201-L237) · [Guardian consume proposal](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2135-L2182)

For a new order, pass `reusePendingProposal: false` to create a fresh proposal at the current account nonce. Pass the order's `signal` to bind preparation and its resulting review to that permission. Aborting rejects preparation promptly and prevents authorization of that review. A Miden or Guardian call already in progress can finish, including an import into the wallet's local store. The SDK keeps the store reserved until that call returns and checks the signal before starting its next lookup, import or preview. If the account is busy with an earlier attempt, reconcile that attempt using its own operation handle.

The wallet rebuilds the fill locally at the synced chain tip using the block and salt bound by the proposal. It checks the input, the private return, the fee and all account changes before asking the EVM wallet to sign. `review.paybackNoteId` identifies the P2ID created **if the fill confirms**. Another taker can fill the offer first. After an interrupted submission, use the saved operation handle to find the original fill. The maker claims its return in a separate transaction using its saved note details and the actual return ID. The Reown and Privy examples walk through the taker's side. [Runnable examples](https://github.com/0xrouss-miden/gotty/tree/main/examples)
