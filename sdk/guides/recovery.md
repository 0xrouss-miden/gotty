# Payment status and recovery

[SDK quickstart](../README.md)

- [Check for an exact transaction and block](#check-for-an-exact-transaction-and-block)
- [Recover an operation after a reload](#recover-an-operation-after-a-reload)
- [Resolve an expired Guardian candidate](#resolve-an-expired-guardian-candidate)
- [Resend a transaction from the same session](#resend-a-transaction-from-the-same-session)

## Check for an exact transaction and block

For Guardian rotation use the separate [private switch backup](./networks.md#change-guardian). An operation handle cannot restore private state or unspent notes.

An order can have two checkpoints. The first identifies the reviewed proposal. The second adds the transaction ID and expiry before broadcast. Save both or merge them without losing the second one. The [single-tab example](./first-payment.ts) uses these helpers from `@gotty/miden/operations`.

- `parseOperationHandle(value, session.id, session.network)` validates the JSON fields, [deployment](./networks.md#amounts-and-saved-data) and account and returns a frozen copy. A session also checks its Guardian on lookup. Only use records your own app associates with the expected order.
- `mergeOperationHandle(previous, update)` keeps the transaction ID if a review-only update arrives later. It rejects a different proposal, signer account, Guardian, approval window or execution. Use an atomic read and update in a shared store.
- `waitForInclusion(session, handle, options)` requires the checkpoint with `txId` and `txExpiresAt`. It checks status every three seconds by default. It returns `included` only when the same proposal, transaction and block window match. `expired` and `replaced` are terminal outcomes. A proposal-only confirmation, `pending` or `unknown` keeps the wait open.

```ts
import { parseOperationHandle, waitForInclusion } from '@gotty/miden/operations'

const saved = parseOperationHandle(JSON.parse(storedRecord), session.id, session.network)
if (saved.proposalId !== order.proposalId) throw new Error('Unexpected proposal')
if (saved.txId) {
  const outcome = await waitForInclusion(session, saved, {
    signal: view.signal, intervalMs: 3_000, timeoutMs: 90_000,
  })
  if (outcome.status === 'included') showReceipt(outcome.receipt)
  else showStatus(outcome.status)
} else {
  showStatus((await session.getOperationStatus(saved)).status)
}
```

The default 90-second timeout includes outstanding reads. A `TimeoutError` means the outcome remains unresolved. Leaving the view or closing the session stops waiting. A read already in progress may finish. This helper never signs, submits or retries a transfer.

If Guardian loses the reply to a signed approval, keep the matching review open and let the user [resume that approval](./payments.md#send-usdcx-and-claim-notes). If the proof or network submission fails later, [check the original attempt](#resend-a-transaction-from-the-same-session). A different device can read the saved checkpoint. Resuming a retained signature or resending a proof needs the same open session.

For a one-off check, `isIncludedReceipt(handle, receipt)` applies the same transaction, proposal and block limits. A busy account delays polling within the same timeout budget. The SDK scans the full eligible block range again before declaring expiry so that a late index entry in an earlier block can still be found.

## Recover an operation after a reload

Only `SpendingSignatureRejectedError` for this proposal confirms refusal of a fresh spend before publication. The user may have declined the spending prompt or canceled Dynamic signing verification before the wallet received the request. A store can atomically close the matching unsigned reservation as declined. Keep the order ID terminal. Treat a generic provider error, even code `4001`, or an interrupted publication as unresolved. Check the original operation and never sign again automatically.

For `ReviewExpiredError` and `ReviewPreflightError`, check `unsignedProposalId`. A matching ID means the SDK stopped before signing or publishing that fresh proposal. A claim UI can release the exact reservation and offer a new review if the saved operation still has no transaction ID. If the ID is absent or different, keep the reservation and check the original operation.

`ReviewPreflightError` identifies which check failed before the spending prompt. `review_height_unavailable` covers block height, `review_service_unavailable` covers an RPC or Guardian outage and `review_wallet_unavailable` covers the wallet. For example, a provider can interrupt its own account lookup or Dynamic can fail to load its verification requirements. Check `cause` for the original failure. The same account read can also fail after signing. A generic wallet error or timeout leaves the outcome unresolved.

When the user cancels an open review, call `session.cancelReview(review.id)` before aborting the caller’s signal. If the SDK stopped a fresh proposal before handing it to the signer, `authorize` rejects with `ReviewCanceledError`. Its name remains `AbortError`. Apply the same `unsignedProposalId` and transaction checks before releasing the reservation.

If the session ends during authorization, the SDK can still return `ReviewCanceledError` for a fresh proposal before signer handoff. This includes the last account or block check and Dynamic verification. The original reason for closing the session stays on `session.signal.reason`. A disconnect alone, a plain `AbortError` or a closed tab cannot establish that signing never started.

If you pass a custom Guardian signer to `MidenPilotWallet.open`, the SDK treats the request as potentially signed once it calls that signer. A fallback wallet can decline after the first wallet signed. The SDK keeps such a refusal unresolved even if the signer passed the original check to the fallback wallet.

If the signer’s reply is lost, check the original operation. A later refusal, expiry or failed block check on the same review cannot establish whether the earlier request was signed.

An `ApprovalPublicationError` can leave a signature in memory even when the account shows no pending transaction. Offer to resume that exact approval in the current session, or let the owner cancel its review. If the local worker fails to start during resume, or a temporary RPC or Guardian outage interrupts reconciliation, the signature remains available for another attempt in that session. A changed network or Guardian identity ends that review. Keep the original reservation and check the saved operation on its original deployment. When retrying a proof for a claim or swap, the SDK rechecks the input before proving and again before the final height and reservation checks.

Closing the session discards the in-memory signature. After reload, reconcile the original order with its saved handle, Guardian and the recipient's records. An unpublished proposal may remain `unknown` indefinitely. If a signed proposal has no transaction checkpoint, elapsed time alone cannot establish that no other device submitted it. Keep the reservation for manual reconciliation. Only offer a separate purchase after resolving the original outcome and obtaining fresh consent.

The [durable payment guide](./durable-payment.ts) shows how a host can look up a public USDCx invoice from a second device. The store reserves the order before approval, merges the transaction before broadcast and rejects a competing proposal. An existing reservation only permits a status check in the example.

Each send, claim or swap review exposes a JSON-safe `review.operation`. Pass `onOperationUpdate` to `connectMiden` to save it before the wallet is asked to approve. The SDK calls the same hook with the exact transaction ID and proof expiry before broadcasting. It awaits each save. If storage rejects, authorization or submission stops at that checkpoint.

A version 1 handle without `approvalExpiresAt` still supports a status lookup. To restore a signed [private transfer](./private-notes.md#send-one-private-note-with-several-fungible-assets) or [swap offer](./swaps.md#restore-a-signed-creation), use the original approval checkpoint with `approvalExpiresAt` and no `txId`. Keep every saved field. If the expiry is missing, check status and look for the original backup before continuing.

Keep the writer limited to your host storage. The active operation reserves the account, so queries such as `getOperationStatus(handle)` from this callback reject with `account_busy`. Run status checks after the operation settles. The same rule applies to the disclosure, file save and verification callbacks.

```ts
import { connectMiden } from '@gotty/miden'
import { parseOperationHandle } from '@gotty/miden/operations'

const session = await connectMiden({
  wallet,
  signal: lifetime.signal,
  onOperationUpdate(handle) {
    // Separate keys preserve the richer checkpoint across tabs and retries.
    const key = ['gotty', handle.network, ...(handle.network === 'mainnet' ? [handle.genesisCommitment] : []),
      handle.guardianCommitment, handle.accountId,
      handle.proposalId, handle.txId ?? 'review'].join('/')
    localStorage.setItem(key, JSON.stringify(handle))
  },
})

// After reopening the same account, read a checkpoint selected from your app's journal.
const entry = localStorage.getItem(checkpointKey)
if (entry) {
  const operation = parseOperationHandle(JSON.parse(entry), session.id, session.network)
  const result = await session.getOperationStatus(operation)
  if (result.status === 'confirmed') showReceipt(result.receipt)
  else showOperationStatus(result.status)
}
```

These records identify private account activity. Keep them within the user's app storage and accept only handles your app saved from the SDK. No note bytes, amounts, recipients, signatures or proofs are included. A separate device needs access to a saved handle to query that operation. A saved review handle alone is enough to recognize its eventual canonical Guardian delta. The enriched checkpoint also permits an exact Miden RPC transaction lookup. An active session can recognize its own execution ID on chain before Guardian marks the delta canonical.

| Status | Evidence |
| --- | --- |
| `confirmed` | Guardian's canonical summary matches the restored proposal. The receipt also includes a transaction ID and block when the saved ID matches the transaction ID reconstructed from the canonical account and note commitments, and Miden RPC reports that transaction for the same account. Older Guardian deltas can support a proposal-only receipt. |
| `pending` | Guardian still knows the matching delta as pending, candidate or retained for reconciliation. |
| `replaced` | A different proposal became canonical at this account nonce. For a saved transaction, the chain read must also be available and consistent with replacement. |
| `expired` | The saved proof missed its full inclusion window. Guardian's canonical account was still below the reviewed nonce and showed no live delta for the review. |
| `unknown` | Available records cannot establish an outcome, including an unavailable service or an approval whose transaction ID was never saved. An elapsed approval window alone cannot establish that a payment failed. |

If a view closes or a local write fails after submission starts, keep the enriched checkpoint. Cancellation, a missing acknowledgement and a local apply error can all occur after the node accepts the payment. Look up that same operation. Keep `unknown` and `pending` orders open, even after their approval window ends.

An incremental scan can pass a block before the RPC indexes its transaction. The session rechecks the original range before settling a canonical response or expiry. If another proposal won the nonce but the RPC is unavailable or still reports your transaction, keep the order open. A later check can resolve the disagreement.

If repeated checks remain inconclusive, ask the owner to compare the original wallet history with the recipient's record of this order. Use the same account, proposal and saved transaction ID. If the device only saved the proposal, look for the later checkpoint in the original app or its protected backup. A new session cannot reconstruct an unsaved broadcast from elapsed time. Keep any decision to replace an unpaid order with the owner.

When the exact receipt arrives, record it against the original order and transaction ID. Make this update idempotent so a failed write can be repeated without authorizing or submitting a second payment. A proposal-only receipt confirms the proposal. Wait for an exact receipt if your order needs the specific transaction and block.

Offer a replacement only after the original is `expired` or `replaced`, the account is current and the order is still unpaid. Check for a payment on another device first. A new payment needs a fresh review and the owner's approval.

[Miden transaction ID](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/transaction/transaction_id.rs) · [Guardian delta lookup](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/get_delta.rs) · [Guardian proposal cleanup](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2632-L2647)

### Resolve an expired Guardian candidate

Use this flow when a transaction still occupies the account's next nonce after its signed approval expires. Give the wallet owner the original operation handle from the app's journal. `inspectExpiredCandidate` uses the existing read session to compare Guardian's account and queue with the signed summary, the account proof and the account's transactions on Miden. Inspection is available on any device connected to that same account. A session grants access to private account data, so handle the identifiers in its checkpoint as private activity records. [Concurrent sessions](./wallet.md#use-the-same-account-on-two-devices)

```ts
import type { CandidateAbandonmentCheckpoint, ExpiredCandidateReview } from '@gotty/miden'

const inspection = await session.inspectExpiredCandidate(operation, { signal })
// Display the account, Guardian, nonce, proposal, transaction, commitments and signed block range.
if (inspection.status === 'eligible') showCandidateReview(inspection.review)
else showCandidateStatus(inspection)

async function saveCheckpoint(value: CandidateAbandonmentCheckpoint, signal: AbortSignal) {
  signal.throwIfAborted()
  const key = ['gotty', 'candidate', value.network, ...(value.network === 'mainnet' ? [value.genesisCommitment] : []),
    value.guardianCommitment, value.accountId,
    value.proposalId, value.candidateTimestamp, value.phase].join('/')
  localStorage.setItem(key, JSON.stringify(value))
}

// Call from the owner's confirmation button with the exact review the session issued.
async function onConfirm(review: ExpiredCandidateReview) {
  // The owner has reviewed and explicitly accepted the effect on dependent operations.
  const result = await session.requestCandidateAbandonment(review, { acceptDependentOperationRisk: true, saveCheckpoint, signal })
  if (result.status === 'acknowledged' && !result.persisted) offerPrivateExport(result.checkpoint)
  showCandidateStatus(result)
}

// On a second device, open the same account and import the owner's saved checkpoint.
const observed = await session.getCandidateAbandonment(checkpoint, { signal })
showCandidateStatus(observed)
```

An eligible review requires the original transaction to be absent throughout its signed window, the chain tip to be past expiry, the previous account commitment to be current and Guardian's queue to contain just that candidate. The review reports whether the queue accepted further submissions at the time of inspection. The SDK scans up to 4,096 blocks per inspection. A missing page, a longer window or a disagreement between services gives `inconclusive`. Transfers prepared by Gotty normally have a much shorter approval window. [Guardian candidate queue](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/get_state_tail.rs)

Ask the owner to accept that an operation another device queues behind this candidate could lose the account state it depends on. Guardian may then retain or discard the dependent operation. Request this consent for each review, including when the queue currently refuses new submissions. Guardian checks the named candidate, and its quarantine can outlast the device's last read. [What Guardian does with a dependent candidate](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/jobs/canonicalization/processor.rs#L929-L956)

The SDK calls `saveCheckpoint` before it opens the owner wallet. If the save fails or the user rejects the request, the app can inspect the operation again. The owner authorizes one Guardian HTTP request. The app displays the review before the wallet opens its typed `GuardianRequest` prompt. Once Guardian acknowledges the request, the SDK calls the writer again with the acknowledgement. If the reply is lost, keep the earlier checkpoint and query its status. A new attempt requires a fresh inspection and another explicit owner action. [Guardian request and quarantine](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/guardian-client/src/http.ts#L754-L848)

| What the app observes | What to show |
| --- | --- |
| `notExpired` on inspection | Show the latest observed block and the signed expiration. |
| `requestUnknown` on submission, or `requestUnconfirmed` on a later read | The original candidate is identifiable. Request acceptance is unconfirmed. An imported acknowledgement by itself cannot establish whether Guardian received the request. |
| `acknowledged` on submission, or `waiting` on a read | Guardian received the request. A live acknowledgement for this candidate and session supports the waiting state. The account can stay locked during quarantine. |
| `landed` | Show the original transaction and the verified block. |
| `abandoned` | Guardian discarded this exact candidate. Refresh the account and reread the original note before offering a new claim. |
| `replaced` | Another transaction occupied the nonce. Show the account state and keep the original operation in the journal. |
| `retained` | Guardian has taken the candidate out of its active queue and kept it for reconciliation. Keep the original operation in the journal. |
| `inconclusive` | The available Guardian and chain evidence cannot establish the outcome. Keep the checkpoint for another read. |

If the wallet disconnects before the HTTP request goes out, the call ends with the session's cancellation reason. A Guardian read already in progress may finish in the background. After dispatch, the original caller can still receive the outcome. An `acknowledged` result with `persisted: false` contains the verified acknowledgement. Offer to save that checkpoint for its original account. A `requestUnknown` result contains the pre-signature checkpoint. Each lets the owner resume on another device.

The recovery request changes the Guardian queue. Any later transfer or claim has its own review and spending signature. Reading the checkpoint on a second device uses that device's own Guardian session. [Private note claim](./payments.md#send-usdcx-and-claim-notes)

### Resend a transaction from the same session

If the node could not acknowledge submission, call `refresh()`. When `retrySubmission` is present, show its ID and expiry and let the user choose whether to resend. The session checks Guardian, inclusion and expiry again. For a claim or swap it also checks whether the input was consumed. The RPC receives a 16-bit nullifier prefix and the client matches the full value locally. The session can then resubmit the saved proof and its original execution result once. Both deliveries identify the same transaction and use the same approval. Closing or reloading the tab releases the proof. The saved operation handle remains available for status lookups. [Miden submission behavior](https://github.com/0xMiden/rust-sdk/blob/v0.17.5/crates/rust-client/src/transaction/mod.rs#L799-L838) · [Miden nullifier lookup](https://github.com/0xMiden/rust-sdk/blob/v0.17.5/crates/rust-client/src/rpc/mod.rs#L553-L574)

```ts
const state = await session.refresh()
const retry = state.retrySubmission
if (retry && await ui.confirmResend(retry.txId, retry.txExpiresAt)) {
  await session.retrySubmission(retry.txId)
}
```

When `state.retryProof` is true, the remaining step is proof generation. A user can choose `session.retryProof()` to prove the existing execution and submit it. Keep status polling read-only and bind both retry actions to a user gesture.
