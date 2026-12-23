# Recover a public payment on another device

The [browser example](../../guides/durable-payment.ts) pays one testnet USDCx invoice. The [SQLite store](./sqlite.ts) keeps the order in a private database on your application server. It uses Node's built-in SQLite module and the same operation parser as the browser. It has no HTTP listener and makes no wallet calls.

## Run the example tests

From the repository root, install with `npm ci` and run `npm run test:orders`. The tests use a temporary database, a local Miden chain and simulated Guardian responses. They close the database and wallet, discard the submission reply, reopen on a new device, and compare the exact transaction and block. No funded account is needed.

## Connect an app

Copy `guides/durable-payment.ts` from the installed SDK to your client. In your server project, copy `sqlite.ts` and point its type-only import at your copy of the guide. Keep the database in a persistent directory private to the service.

```ts
import { openOrderDatabase, sqliteOrders } from './sqlite.ts'

const db = openOrderDatabase('/var/lib/my-app/orders.db')
const store = sqliteOrders(db, signedInCustomer.id)
```

Open one connection per worker and close it on shutdown. SQLite waits up to 250 ms for a competing writer. This wait is synchronous, so keep busy databases off the request event loop. Never hold a transaction open while waiting for a wallet or network response. If a lock persists, check the existing reservation and reconcile the same order before taking further action.

Use the app's existing authenticated routes to implement `OrderStore` on the client. For each call, look up the invoice by its original order ID and the signed-in customer. Compare the stored payer, recipient and amount to the request. Pass the server's original terms to SQLite. Reject any mismatch. Treat a storage error as a failure. Return `null` only when the order has no reservation.

The payer is the selected Miden account ID. Keep the order ID, amount string and recipient spelling stable across devices. A `BasicWallet` address can include a routing suffix. Keep the full address on the invoice even when the review shows its shorter account address. Compare the decoded account ID and routing tag when checking these forms. The app supplies a review UI that shows the payer, recipient, amount, asset, proof mode and fee. Use the same order when a response is lost.

```ts
const result = await payOrCheckOrder({
  wallet, signal, store: orderApi, order: invoice, confirm: showPaymentReview,
})

// After a reload or login on a second device, use the same signed-in customer.
const recovered = await payOrCheckOrder({
  wallet: otherWallet, signal: otherSignal, store: orderApi, order: invoice,
})
```

To check a saved order with the payer's open session, call `await checkSavedOrder(session, order, store, signal)` from the same guide. It reads the stored handle and checks the public output. Your host keeps the session open. When you need a new session, `payOrCheckOrder` also accepts the host's `reconnect` setting.

## When to credit the order

- Only `included` gives an exact receipt and a matching public output in this example. The merchant should independently verify payment before fulfillment.
- `not_started` means no reservation was visible. Refresh the same order before offering an explicit new attempt.
- `declined` covers refusal of the app review and a verified refusal of the first offline spending prompt. In the latter case the SQLite store closes the exact unsigned reservation atomically. Reopening that order returns the same decision. Any new purchase needs fresh consent and a new ID.
- A generic wallet error, a lost reply or failure to save a transaction can leave a proposal-only record. Reconcile `proposal_only`, `unverified` and timeouts against the original order. A store without `denyUnsigned` also keeps the original reservation after an offline refusal.
- Preserve expired and replaced orders for investigation. Never delete an ambiguous reservation to retry a purchase. [Recovery decisions](../../guides/recovery.md)

This example covers public USDCx. A private note needs its original file and separate confidential delivery. Keep account and order data out of shared logs.
