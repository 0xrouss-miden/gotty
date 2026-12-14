# How a Gotty payment moves through the SDK

An app selects an EVM wallet and owns the order record. A Gotty session owns the Miden client and its temporary store. Guardian keeps the co-signed account state. The app can recover a receipt with a new session and the stored operation handle.

Start with the [payment example](./sdk/guides/first-payment.ts) for application code or the [local chain test](./sdk/tests/first-payment.test.ts) to trace the same path without a funded wallet.

## Where each decision lives

| Owner | Responsibility |
| --- | --- |
| [connectMiden](./sdk/src/index.ts) and [EVM binding](./sdk/src/evm.ts) | Bind the selected provider or typed-data signer to a session. End it on logout or a wallet change. |
| [Wallet](./sdk/src/miden/wallet.ts) | Open and close the session. Route each request through the scheduler and the appropriate payment, note or swap builder. |
| [Candidate recovery](./sdk/src/miden/candidate-recovery/index.ts) | Inspect a signed interval, consume one review and reconcile an abandonment checkpoint. Only the session that received an acknowledgement remembers it. |
| [Account observer](./sdk/src/miden/account/observer.ts) | Serialize access to the native store, share reads across subscribers and drain outstanding work before disposal. |
| [Account state](./sdk/src/miden/account/state.ts) | Compare the local account, Guardian state and chain data. Recover public notes and release scoped native handles. |
| [Review approval](./sdk/src/miden/proposals/approval.ts) | Hold the reviewed intent, save required backups, recheck the proposal and obtain or resume the matching approval. |
| [Transaction lifecycle](./sdk/src/miden/transactions/lifecycle.ts) | Own the attempt from execution through proof, submission, reconciliation and the single permitted resend. |
| [Operation handles](./sdk/src/miden/operation-recovery/handle.ts) and [receipt reads](./sdk/src/miden/operation-recovery/chain.ts) | Parse saved checkpoints and check the proposal and transaction against Guardian and the chain. |
| [Checkout host](./sdk/src/dapp/host.ts) and [order journal](./sdk/src/dapp/journal.ts) | Scope requests to the connected frame and keep the order tied to its original operation. |

## Two checkpoints, one purchase

1. **Before approval**, save the proposal handle with the order. Required private files have their own save callbacks. A rejected save stops the next step.
2. **Before submission**, merge the transaction ID and expiry into the same record. A progress update only describes the current stage. It cannot establish inclusion.
3. **After an interruption**, load the original handle and check its status. A receipt with the matching transaction ID and block establishes exact inclusion. An unresolved result calls for another status check. Only the session holding the original proof can offer a resend. [Recovery decisions](./sdk/guides/recovery.md)

A host storage callback runs while the session has reserved the account. Keep it limited to storage. An active read finishes first, while queued or new reads can reject with `account_busy`. Retry them after the foreground call settles. Listeners can update the UI or explicitly abort an action. Their return values and exceptions have no effect on payment completion.

## Changing the implementation

- Keep method overrides for the pinned Guardian and Miden clients in [client-compat.ts](./sdk/src/miden/guardian/client-compat.ts). The reservation must cover the entire override. Check [restoration and dispatch](./sdk/tests/client-compat.test.ts) and the [submission scenarios](./sdk/tests/submission-recovery.test.ts) when changing dependencies.
- Preserve [the package entry points](./sdk/tests/public-api.test.ts) and the versioned operation format. The [installed consumer](./sdk/tests/browser/consumer.mjs) compiles the guide against the archive. The source demo uses a development alias, so a successful demo build alone cannot validate packaging.
- Run `npm ci` and [`npm run verify`](./README.md#develop-and-package) with Chrome. The optional `--testnet` check ends before account lookup. Funded transactions and independent app trials have [separate acceptance criteria](./sdk/PLAN.md).
