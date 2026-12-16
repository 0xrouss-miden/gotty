# Payments and recovery

Choose the starter from the installed SDK before connecting. Copy it into the app or adapt its logic. The app owns consent and the link between an order and a proposal.

- **Single tab.** `openPayments` in `guides/first-payment.ts` uses `sessionStorage` and the default remote prover. Keep `review.id` with the order.
- **Durable orders.** `payOrCheckOrder` in `guides/durable-payment.ts` opens and closes a session per call. On reload omit `confirm`. The user may still see identity prompts. Once the session closes, only the saved operation is available for recovery.

In the durable starter, `PaymentOrder` identifies the invoice. The server stores the proposal ID in the reserved operation handle. Scope `OrderStore` to the authenticated customer. Enforce uniqueness for order and proposal when reserving. On load and update, check the original invoice terms and return or merge only that order’s handle.

## Review before signing

1. For a new USDCx send, use the recipient’s Miden address, `parseAmount` on decimal text (six places) and `reusePendingProposal: false`. For a public claim, let the user select a note from `session.refresh()` and call `session.prepareClaim(note.id)`.
2. Show the review’s actual recipient, amount, fee and visibility as applicable. Explain proving from the connection settings. Public reviews omit it. The default remote prover receives the witness. For local proving pass `proving: 'local'` when connecting and keep that choice.
3. On decline call `session.cancelReview(review.id)`. On acceptance reserve the order and persist `review.operation` before `session.authorize(review.id)`. For private operations await disclosure consent and required file backups before signing.
4. For custom storage, register `onOperationUpdate` at connection time. Use `mergeOperationHandle` to retain the proposal before signing and the transaction ID and expiry before broadcast. Await writes, propagate failures and avoid session reads inside the callback.

## Check the same order

For custom storage, parse the handle with `parseOperationHandle(value, session.id)` and compare its proposal ID with the saved reservation. Import recovery helpers from `@gotty/miden/operations`.

| Evidence | Action |
| --- | --- |
| Proposal only | Call `session.getOperationStatus(handle)`. A proposal alone cannot prove exact inclusion. |
| Transaction ID and expiry | Use `waitForInclusion(session, handle)`. Require the matching transaction and block. For invoices verify the public output against the original recipient, asset and amount. |
| Timeout, lost reply, `pending` or `unknown` | Keep the order unresolved. Recheck the original operation without starting a second payment. |
| `expired` or `replaced` | Treat the attempt as terminal. A new payment requires a separate decision. |

Test decline, failed storage, double clicks, reload and a lost response. Checking status must never request another spending signature. For a signed proposal with a missing reply, see [interrupted payments](troubleshooting.md#interrupted-payment).
