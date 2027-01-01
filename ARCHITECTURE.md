# How a Gotty payment moves through the SDK

An app selects an EVM wallet and owns the order record. A Gotty session owns the Miden client and its temporary store. Guardian keeps the co-signed account state. The app can recover a receipt with a new session and the stored operation handle.

Start with the [payment example](./sdk/guides/first-payment.ts) for application code or the [local chain test](./sdk/tests/first-payment.test.ts) to trace the same path without a funded wallet.

## Where each decision lives

The [package manifest](./sdk/package.json) defines the nine supported import paths. The files and folders below are internal. A change to the approval flow should have one implementation for the payment guide, the demo and a merchant checkout.

| Code | Responsibility |
| --- | --- |
| [EVM session](./sdk/src/evm.ts), [provider](./sdk/src/evm/provider.ts) and [signer](./sdk/src/signer.ts) | Bind the selected account to its EIP-712 callback. Stop using that account on logout, change or disconnect. |
| [Dynamic connector](./sdk/src/dynamic.ts) | Check the original login and credential. The [external provider](./sdk/src/evm/dynamic-provider.ts) checks account access before and after signing. [Embedded verification](./sdk/src/evm/dynamic-step-up.ts) ties each challenge to one request. |
| [connectMiden](./sdk/src/index.ts) and [wallet](./sdk/src/miden/wallet.ts) | Open one account, connect its services and close them together. The wallet owns the session lifetime and schedules work through the [account observer](./sdk/src/miden/account/observer.ts). |
| [Account state](./sdk/src/miden/account/state.ts) and [Guardian](./sdk/src/miden/guardian/authority.ts) | Reconcile the local account with Guardian and the chain. Keep authenticated calls tied to the active wallet. |
| [Payments](./sdk/src/miden/payments/index.ts), [notes](./sdk/src/miden/notes/private.ts) and [swaps](./sdk/src/miden/swaps/prepare.ts) | Copy caller inputs, validate the intended assets and prepare a review. Private sends and swap offers share [signed approval restoration](./sdk/src/miden/proposals/creation.ts). |
| [Proposal preparation](./sdk/src/miden/proposals/preparation.ts) and [approval](./sdk/src/miden/proposals/approval.ts) | Stage the review. On approval, save the host's backups, recheck the proposal and obtain or resume its signature. |
| [Transactions](./sdk/src/miden/transactions/lifecycle.ts) and [proving](./sdk/src/miden/proving/policy.ts) | Track execution, proof, submission and reconciliation. Keep the exact proof for the single permitted resend. |
| [Operation recovery](./sdk/src/miden/operation-recovery/lookup.ts) | Bind a [saved handle](./sdk/src/miden/operation-recovery/handle.ts) to this account and Guardian. Check the proposal, transaction and receipt against the chain. Rebuild a [private payment's file](./sdk/src/miden/operation-recovery/private-note.ts) from Guardian's record. Give its [note](./sdk/src/miden/notes/private.ts) to Note Transport or look for its claim when the host asks. |
| [Candidate recovery](./sdk/src/miden/candidate-recovery/recovery.ts) | Inspect the signed interval of an expired proposal and consume one session's review. Another session can check a [portable checkpoint](./sdk/src/miden/candidate-recovery/checkpoint.ts) without inheriting permission to sign. |

## Network and Guardian boundaries

[Deployment profiles](./sdk/src/miden/profiles.ts) supply host-selected genesis, service URLs, Guardian signing commitment and fee issuer. [Service verification](./sdk/src/miden/account/verify.ts) compares both RPC identity reads, synced fee information and Guardian environment, key and session support. The wallet freezes a configuration per connection. The app closes the session and grants before selecting another network. [Issuer metadata](./sdk/src/miden/asset-metadata.ts) is indexed by network and ID. A ticker has no authority.

Testnet's account seed, reconnect keys, v1 handles and payment protocol keep their old meaning. Mainnet binds all four to its own genesis. A [recovery handle](./sdk/src/miden/operation-recovery/deployment.ts) has to match the selected deployment before an authenticated lookup. The iframe and adapter each require an explicit Mainnet selection and use separate journal and outbox namespaces. No service failure selects a fallback network.

A [Guardian change](./sdk/src/miden/guardian-switch/switch.ts) reserves the account and checks the owner, current state, empty queue, target key, note recovery and exact slot change plus fee. The application stores private copies before signing and submission. Dispatch retires the old session. [Reconciliation](./sdk/src/miden/guardian-switch/recovery.ts) checks the original transaction and account against the chain. Registration discloses private state only with new consent. Restoring notes uses the current account, including when a later transaction advanced it. The [operator and recovery guide](./sdk/guides/networks.md) describes the limits.

## Funding a Miden account

The optional [bridge workspace](./bridge/README.md) exposes the [Testnet catalog](./bridge/src/catalog.ts) and loads the selected [provider](./bridge/src/providers) through [public exports](./bridge/src/index.ts). Each provider reads its own record format and returns [typed evidence](./bridge/src/core/types.ts) for offline display. Providers share [wallet dispatch](./bridge/src/core/dispatch.ts) and [source receipt checks](./bridge/src/core/source-receipt.ts). Circle and Agglayer derive an [exact mint note](./bridge/src/miden/mint-note.ts). Epoch reports solver settlement separately. NEAR Intents uses separate mainnet client and server exports.

The [dashboard](./demo/src/ui/funding-panel.tsx) watches for a saved deposit for the connected wallet and account, including one started in another tab. It loads [Fund account](./demo/src/funding/fund-account.tsx) when a deposit exists or the user opens the panel. The panel shows the [deposit terms](./demo/src/funding/deposit-review.tsx). The [funding hook](./demo/src/funding/use-funding-transfer.ts) polls the original transfer on reload. Only explicit user actions can reach the [Dynamic wallet adapter](./demo/src/funding/dynamic-wallet.ts). An [external wallet](./demo/src/funding/external-wallet.ts) can restore account access separately from signing a transaction.

The [record reader](./demo/src/funding/transfer-record.ts) keeps the validated transfer alongside its original JSON. The [transfer journal](./demo/src/funding/transfer-journal.ts) uses two [Web Locks](./demo/src/funding/locks.ts) per account pair. The prompt lock keeps another tab from moving a deposit during approval. The journal lock covers only the comparison of the original bytes and the storage update. When a write needs both, take the prompt lock first.

The [embedded wallet](./demo/src/funding/embedded-wallet.ts) also locks the source network and sender across recipients while signing and broadcasting. It checks the pending nonce before signing, after signing and after the provider saves the hash and rechecks the route. A stale nonce before saving returns the transfer to review. After saving, the journal retains the hash.

The [claim journal](./demo/src/funding/claim-journal.ts) matches dashboard claims to active and archived deposits. For a linked claim it takes the prompt lock before the SDK saves the review, then reserves the note at the first successful checkpoint. A second tab cannot save a competing review in between. Each reservation follows its note across reloads.

The [claim status check](./demo/src/funding/claim-status.ts) runs before offering another review and again before releasing a reservation. If proving stopped before the transaction ID was saved, it can check an exact [candidate checkpoint](./examples/shared/candidateCheckpoint.ts) without replacing the owner's active review. An issuer and amount match can reserve a new claim, but only a verified note ID ties a retry to a particular deposit.

After delivery, the demo uses the ordinary Miden claim review. [Transfer recovery](./demo/src/funding/transfer-recovery.ts) looks up the pre-broadcast transaction in the [operation store](./demo/src/operation-store.ts). Only a matching input note, receipt and inclusion block mark the account funded. Apps that only need Miden payments can install `@gotty/miden` independently.

## Checkout and wallet adapters

The [host](./sdk/src/dapp/host.ts) grants a frame access to selected features. [Checkout](./sdk/src/dapp/checkout.ts) matches requested terms and disclosure to the prepared review. The [order manager](./sdk/src/dapp/orders.ts) owns in-flight requests, reservations, approval retries and receipt lookup. The [journal](./sdk/src/dapp/journal.ts) ties each order to its original operation. The [outbox](./sdk/src/dapp/outbox.ts) stores the original private payment file and records the recipient’s acknowledgement.

The [wallet adapter](./sdk/src/wallet-adapter/adapter.ts) uses the same [frame client](./sdk/src/dapp/client.ts). A merchant can connect and check status without loading the Miden runtime. The [output reader](./sdk/src/wallet-adapter/output.ts) loads it on demand to verify a public invoice's note.

## Two checkpoints, one purchase

1. **Before approval**, save the proposal handle with the order. Swap files and optional copies of private notes have their own save callbacks. A rejected save stops the next step.
2. **Before submission**, merge the transaction ID and expiry into the same record. A progress update only describes the current stage. It cannot establish inclusion.
3. **After an interruption**, load the original handle and check its status. A receipt with the matching transaction ID and block establishes exact inclusion. An unresolved result calls for another status check. Only the session holding the original proof can offer a resend. [Recovery decisions](./sdk/guides/recovery.md)

A host storage callback runs while the session has reserved the account. Keep it limited to storage. An active read finishes first, while queued or new reads can reject with `account_busy`. Retry them after the foreground call settles. Listeners can update the UI or explicitly abort an action. Their return values and exceptions have no effect on payment completion.

## Changing the implementation

- Put a workflow and its types in the feature that owns the decision. Use named exports for the intended interface. Keep public types independent of native implementations, including when re-exporting a type. The [dependency tests](./sdk/tests/architecture.test.ts) check the emitted JavaScript and declarations separately.
- Keep a review, its approval and a retained proof with their original session. The [candidate tests](./sdk/tests/candidate-request.test.ts) cover which data can travel to a new session. The [payment tests](./sdk/tests/first-payment.test.ts) recover receipts after a reload.
- Release [native handles](./sdk/src/miden/native-handles.ts) inside the operation that allocated them. Use a scope with `try` and `finally` when the operation crosses an `await`. Route UI updates through [notifications](./sdk/src/notifications.ts) and await consent and storage directly.
- Pass the [same Miden client view](./sdk/src/miden/account/preparation-client.ts) to MultisigClient and the wallet. During a reserved preparation it checks cancellation around the public sync, account, note and preview calls. Native receivers, methods and resource objects stay intact. Run the [client tests](./sdk/tests/preparation-client.test.ts) when upgrading Miden.
- Keep Guardian method overrides in [client-compat.ts](./sdk/src/miden/guardian/client-compat.ts). Guardian 0.22 signs and retries internally and has no dispatch hook. The adapter owns the private transport access and the exact HTTP routes for approval, execution and [candidate recovery](./sdk/tests/candidate-request.test.ts). The reservation must cover the entire override. Check [restoration and dispatch](./sdk/tests/client-compat.test.ts) and the [submission scenarios](./sdk/tests/submission-recovery.test.ts) when changing dependencies.
- Preserve [the package entry points](./sdk/tests/public-api.test.ts) and the versioned operation format. The [installed consumer](./sdk/tests/browser/consumer.mjs) compiles the guide against the archive. The source demo uses a development alias, so a successful demo build alone cannot validate packaging.
- Run `npm ci` and [`npm run verify`](./CONTRIBUTING.md#develop-and-package) with Chrome. The optional `--testnet` check ends before account lookup. Funded transactions and independent app trials have [separate acceptance criteria](./sdk/PLAN.md).
