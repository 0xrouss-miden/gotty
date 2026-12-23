# Send and claim payments

[SDK quickstart](../README.md)

- [Send USDCx and claim notes](#send-usdcx-and-claim-notes)
- [Send a public payment the sender can recover](#send-a-public-payment-the-sender-can-recover)
- [Transfer another fungible token](#transfer-another-fungible-token)

## Send USDCx and claim notes

A USDCx amount is a `bigint` in base units. One USDCx equals `1_000_000n`. Show the returned review, including the fee, before authorizing a payment.

Convert typed text with `parseAmount`. It accepts a point or a comma before up to six decimal places and reads back what `formatAmount` prints, such as `1,250.75`. Text such as `1,000` means one thousand to some people and one to others, so `parseAmount` throws and asks for a point. A point always marks decimals, so `1.000` is one USDCx.

```ts
const review = await session.prepareSend({ to: recipientMidenAddress, amount: 1_000_000n })
if (await confirmWithUser(review)) {
  await session.authorize(review.id)
  const status = await session.refresh()
  showStatus(status) // Refresh while pending. A confirmed receipt includes the proposal ID.
} else {
  session.cancelReview(review.id)
}
```

Use the [first-payment example](./first-payment.ts) to persist the operation before signing and wait for a [transaction ID and block](./recovery.md#check-for-an-exact-transaction-and-block). The snapshot above can report a proposal-only confirmation.

On the recipient, call `session.refresh()` to list `notes`. Use `prepareClaim(note.id)` for a public note and `prepareClaim(note.id, { confirmDisclosure })` for a private one. Collect consent for the services described in the callback. Both claims use the same review and authorization flow. [Demo flow and confirmed testnet payments](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/demo/README.md#testnet-evidence)

Preparing a new send, claim or swap creates a local review. `authorize(review.id)` saves the operation handle, asks the selected EVM wallet to sign and publishes that same proposal and approval to Guardian. Closing a review, declining the signature, or failing to save the handle leaves a new proposal's slot free. Another device can recover proposals previously published to Guardian. A handle for an unpublished review can return `unknown` there. [Guardian proposal admission](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/push_delta_proposal.rs#L383-L422)

If `authorize` throws `ApprovalPublicationError` with code `approval_publication_unknown`, the wallet already signed and Guardian's response is uncertain. Keep the matching review open so the user can choose **Resume signed approval**. Call `session.resumeSignedApproval(error.proposalId)` on that session. It requires the retained signed draft, checks Guardian for the exact approval and can publish the original signature again. If recovery would require another wallet prompt, it stops. For a private send, make the file-saving callback idempotent for that proposal and note ID. After a reload, use the saved handle to check status. [Operation recovery](./recovery.md#recover-an-operation-after-a-reload)

A new account can claim its first testnet USDCx note and pay the fee from that note. Version 0.4.1 checks that the deployment uses the registered account's code and all its initial storage, including its signer policy. The review shows the incoming amount and fee before asking the wallet to authorize.

The app can call `cancelReview(review.id)` or abort the signal passed to `authorize(review.id, signal)` while a wallet prompt is open. If the signature already reached Guardian or submission started, check the original operation with `refresh()` before preparing another payment.

An `AccountConflictError` with code `account_busy` can mean a review is still open, even when `(await session.refresh()).pending` is false. Finish or cancel the review before starting a different operation. If publication is uncertain, keep the review and offer `resumeSignedApproval`. Explicit cancellation discards the in-memory copy of the signature. It cannot revoke an approval that Guardian received. For an operation already in flight, refresh and check the original handle. If another device has advanced the account since review, the code is `account_state_changed`. Refresh and ask the user to review the updated operation.

During authorization, `ReviewExpiredError` distinguishes a proposal that reached its approval expiry (`review_expired`) from a recoverable send that reached its recovery block before approval (`recovery_block_reached`). Check the saved operation for any earlier attempt. For a new funding review, choose a future recovery block.

When the account cannot cover an operation, preparing its review throws `InsufficientBalanceError` with code `insufficient_balance`. The `reason` is `asset` when the balance is below the amount, or `fee` when the native balance cannot also pay the fee. The wallet is never asked to sign. If Miden refused the transaction, `cause` keeps its original error. An embedded checkout reports either case to the merchant as `unavailable`.

### Send a public payment the sender can recover

Use `prepareRecallableSend` when the recipient may need time to collect USDCx and the sender wants a way to recover an unclaimed payment. The recipient can claim the public note as soon as funding is included. From the absolute Miden block `reclaimAtBlock`, both accounts can consume it. The first consumption included on chain wins. Reaching that block alone leaves both balances unchanged. [Miden P2IDE script](https://github.com/0xMiden/protocol/blob/673ed0c7d080d82dfdaed3d36d69ce33c894fbbb/crates/miden-standards/asm/standards/notes/p2ide.masm#L57-L124)

The session checks the USDCx issuer against the fee asset reported by Miden. Its transfer policy applies when funding the note and when either account claims it. [Testnet issuer](https://status.testnet.miden.io/) · [Miden asset callbacks](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/asm/kernels/transaction-core/src/callbacks.masm)

The example uses an app-owned journal scoped to the selected EVM wallet and Miden account. Its `updateOperation` merges the SDK's checkpoints into the existing record for that proposal. Await the IndexedDB transaction so a reload can recover the handle written before signing or its transaction ID written before broadcast. [Connector example journal](https://github.com/0xrouss-miden/gotty/blob/main/examples/shared/recallablePaymentRecord.ts)

```ts
import { connectMiden, type MidenSession, type RecallableSendReview, type RecallReview } from '@gotty/miden'

const session = await connectMiden({
  wallet, signal: walletSelection.signal,
  onOperationUpdate: (handle, signal) => journal.updateOperation(handle, signal),
})

async function approvePayment(
  session: MidenSession, review: RecallableSendReview | RecallReview, save: () => Promise<void>,
) {
  let saved = false
  try {
    if (!(await confirmWithUser(review))) return false
    await save()
    saved = true
  } finally {
    if (!saved) session.cancelReview(review.id)
  }
  await session.authorize(review.id)
  return true
}

const funding = await session.prepareRecallableSend({
  to: recipientMidenAddress,
  amount: 1_000_000n,                 // 1 testnet USDCx
  reclaimAtBlock: selectedBlock,      // absolute future block chosen by the sender
  signal: walletSelection.signal,
})
await approvePayment(session, funding, () =>
  journal.saveFunding({ operation: funding.operation, noteId: funding.noteId }))
```

Pass a plain options object with `to`, `amount`, `reclaimAtBlock` and an optional `signal`. The SDK rejects extra terms, including private visibility or another asset issuer. For an ordinary `prepareSend`, omit the recovery block field entirely.

Show the destination, amount, fee, public visibility and recovery block before signing. The transaction approval also has its own `expiresAt`. A funding approval already delivered to Guardian can still be included at or after the recovery block. Either party can then consume the note. The recipient selects it in their refreshed account and uses the usual `prepareClaim(noteId)` and `authorize` flow. [Try the connector example](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#try-a-recallable-usdcx-payment)

On another device, reconnect the original sender account and load the saved funding operation and note ID. `prepareRecall` checks the funding transaction and the note against Guardian and Miden. A successful review includes the original recipient, amount, recovery block, funding transaction and the fee for the new operation.

```ts
const recall = await senderSession.prepareRecall({
  operation: saved.operation, noteId: saved.noteId, signal: walletSelection.signal,
})
if (await approvePayment(senderSession, recall, () => journal.saveRecoveryAttempt(saved, recall.operation))) {
  const handle = await journal.getOperation(recall.operation)
  showOperationStatus(await senderSession.getOperationStatus(handle))
}
```

Each recovery attempt has its own proposal ID. Keep its handle alongside the original funding record and use the same `onOperationUpdate` writer on the reconnected session. A dismissed dialog or a failed first save releases the unsigned review. If signature delivery is inconclusive, use the saved handle and the session's `resumeSignedApproval` flow while that review is open. On another device, import the original handle and check its status. Authorizing a fresh funding review creates a separate payment. Apps that require one payment per invoice across devices can reserve the invoice in their shared order store. [Reconcile a signed approval](./recovery.md#recover-an-operation-after-a-reload)

`RecallUnavailableError.reason` is `too-early` when the observed tip is below `reclaimAtBlock`, `spent` when the note has been consumed, or `unverified` when the SDK cannot establish its funding. For `too-early`, show both heights from the error. For `unverified`, a failed Guardian or RPC read preserves the original error in `cause`. Retry a transient read with the same handle and note ID. When the evidence is missing or inconsistent, verify the saved identifiers and funding before continuing.

For `spent`, an **included transaction for the user's own reviewed claim or recovery** identifies who received the credit. The lookup of an imported handle describes that operation alone. A receipt with only `proposalId` establishes Guardian canonicity. A matching `txId` and `block` establish transaction inclusion. To bind an imported funding operation to a particular note, use the funding evidence verified by `prepareRecall`. [Operation receipts](./recovery.md#recover-an-operation-after-a-reload)

## Transfer another fungible token

Identify the token by its issuing faucet account. Pass an amount as a positive `bigint` in that token's base units. The SDK accepts a testnet Bech32 address or a hex account ID as `faucetId` and returns the canonical hex ID in reviews. The chain charges the fee in the native asset identified by `session.tokenId`.

```ts
const session = await connectMiden({
  wallet,
  signal: lifetime.signal,
  noteFaucets: [faucetId],
})
const state = await session.refresh()
const available = state.account.assets.filter(asset => asset.kind === 'fungible')
showBalances(available) // Each entry has its own issuerId and bigint amount.

const review = await session.prepareSend({
  to: recipientMidenAddress,
  faucetId,
  amount: 375n,
})
if (await confirmPayment(review.amount, review.faucetId, review.fee, review.feeFaucetId)) {
  await session.authorize(review.id)
} else {
  session.cancelReview(review.id)
}
```

The recipient can enable discovery for specific faucets with `noteFaucets: [faucetId]`, or use `'all'` for a wallet that displays every supported fungible payment. `refresh()` and `watchAccount()` apply the same selection. The existing `balance` and `notes` fields continue to describe the native asset. To review a payment from `state.fungibleNotes`, pass its `id` and `faucetId` to `prepareClaim(note.id, { faucetId: note.faucetId, confirmDisclosure })`. The app then displays both assets from the review and asks the user to authorize. Omitting `faucetId` selects the native asset for a send, claim or private file import.

Use the token's verified decimal precision for display. If the app has no metadata for this issuer, show its faucet ID and base units. A token's symbol alone cannot identify it. An account that claims another issuer's token needs a native balance to cover the claim fee. Only add or subtract `review.fee` from `review.amount` when the two faucet IDs match. [Miden token registry](https://github.com/0xMiden/token-list) · [Fungible asset identity](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/asset/fungible.rs)

For a private payment set `visibility: 'private'` and provide the same `confirmDisclosure` callback used for USDCx. Once the payment confirms, [deliver the note](./private-notes.md#deliver-a-private-payment) through Note Transport or as a file. A recipient with a file imports the original bytes with `importPrivateNote(bytes, expectedNoteId, { faucetId: expectedFaucetId })`. The recipient can compare that issuer with the payment instructions. The SDK checks the asset in the file and authenticates the note against Miden before a claim.
