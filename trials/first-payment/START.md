# Make one payment from your app

**Start the timer when you open this page.** Use your existing browser app and the wallet input assigned to you. Display your Miden Testnet address and get a matching receipt for one public payment of **0.01 test USDCx** to the separate recipient you control **before 30:00**. Include installation, prompts, proving and network time. Recovery has its own timer.

## Install the private build

Use a test branch with Node 22.13+ on the 22.x line or Node 24+, npm and your app's dependencies installed. Keep this folder private. You have everything you need from Gotty here.

1. Check the archive against `SHA256SUMS` in this folder. On macOS or Linux, run `shasum -a 256 -c SHA256SUMS`. Stop on a mismatch.
2. Copy the supplied `.tgz` into `vendor/` in your app. Use the following commands from your app root. Choose a fresh destination if either example already exists.

```sh
npm install ./vendor/gotty-miden-0.24.0-dev.12.tgz
mkdir -p src
cp -n node_modules/@gotty/miden/guides/first-payment.ts src/first-payment.ts
cp -n node_modules/@gotty/miden/guides/durable-payment.ts src/durable-payment.ts
```

3. Use the archive's peer versions for [Guardian 0.22 and Miden](../../sdk/guides/wallet.md#upgrade-from-dev3). Follow the [Vite](../../sdk/guides/wallet.md#configure-vite) or [Next.js](../../sdk/guides/wallet.md#nextjs-app-router) setup. Start the [quickstart at Connect an existing wallet](../../sdk/README.md#connect-an-existing-wallet). Skip the repository build instructions. Team A uses `fromEip1193` with its selected provider. Team B uses `fromTypedDataSigner` with its existing signing callback. Keep one session per selected wallet. On switch or logout abort the controller and await `session.close()`.

## Connect and save the order

On both devices use `openPayments(wallet, lifetime.signal, accountId)`. Use the funded sender's [hex Miden account ID](../../sdk/guides/wallet.md#recover-or-choose-an-account) from setup as the third argument, even if only one account is available. Show the address and spendable balance and record the elapsed time. Keep the opening balance and [account history](../../sdk/guides/account.md#read-account-history) for comparison. Stop on an unexpected account or unresolved operation.

Save the order with the sender ID, recipient, issuer, amount and `review.id` before `authorize`. Keep one proposal per order. The [copied example](../../sdk/guides/first-payment.ts) uses `sessionStorage`, which disappears with the tab. Choose a way to keep [both checkpoints](../../sdk/guides/recovery.md#recover-an-operation-after-a-reload) before signing and before broadcast, including `txId` and `txExpiresAt` in the second one.

- **Single writer for this trial.** Use a dedicated test profile with one app tab. Replace both `sessionStorage` calls in your copy with `localStorage`. The example merges and saves each update under `gotty/testnet/<accountId>/<proposalId>`. Keep the order separately in your private app storage.
- **Existing shared store.** Before `authorize`, atomically reserve the immutable order ID with `review.operation`. If already reserved, stop and check the existing order. Keep the tab cache for `payments.check`. In `onOperationUpdate`, merge each handle with `mergeOperationHandle`. Once it has `txId`, await the update to that same order. [Example store contract](../../sdk/guides/durable-payment.ts)

Let storage errors stop the operation. Keep a private list of event names only. For the single writer, mark each save after `localStorage.setItem` succeeds. For the shared store, mark the review after `await store.reserve(...)` succeeds and the transaction after `await store.update(...)` succeeds.

Pass a progress callback as the third argument to the quickstart's **single** `session.authorize(review.id, lifetime.signal, onProgress)` call. Check that the review save precedes `signing` and the transaction save precedes `submitting`.

## Record the first receipt

- Review the public recipient, issuer, amount, fee and proof mode. Stop if the balance cannot cover the amount plus the displayed fee. The example uses the remote prover by default. [What gets shared](../../sdk/guides/wallet.md#generate-the-transaction-proof-on-the-users-device)
- Once the app can save both checkpoints, approve once. Keep the updated record even if the app loses the reply.
- Record the elapsed time at the first `included` result matching your proposal, transaction ID and block. Refresh the sender and check the balance fell by exactly the payment plus its fee. Keep identifiers in your own app.

Use the [read-only helper](../../sdk/guides/durable-payment.ts) on both devices. It also checks the public output against the recipient, USDCx issuer, amount, transaction and block. Here `order` is the original invoice with `id`, `accountId`, `recipient`, `usdcx: '0.01'`, `issuer` and `proposalId`. Load the merged handle for that order from your private store as `saved`.

```ts
import { checkSavedOrder } from './durable-payment'

if (order.issuer !== session.tokenId || saved.proposalId !== order.proposalId) {
  throw new Error('Check the original order')
}
const result = await checkSavedOrder(session, order, { load: async () => saved })
if (result.status === 'included') showReceipt(result.receipt)
else showStatus(result.status)
```

If the reply is lost, record where you stopped. At 30 minutes freeze the timed result, even during authorization. Wait for any active `authorize` call to finish or reject before querying that session. A timeout or `account_busy` leaves the outcome unknown. Check the [original operation](../../sdk/guides/recovery.md#check-for-an-exact-transaction-and-block) read-only. Do not start a second payment.

## Recover on another device

Time this separately. Use a clean browser on another physical device. Open your app, reconnect the same wallet and use the original account ID. Load the latest order and handle from your own store. If your store is local, transfer that record privately between your devices. A new tab cannot read the original tab's `sessionStorage`.

Repeat only the read-only check above. Compare address, proposal, transaction ID, block and balance after amount and fee. Connection prompts are expected. Stop if asked to approve another spend. Check the sender's history and final balance for exactly one payment and fee across both devices. Check the latest handle for each trial operation with `session.getOperationStatus`. Report any unresolved attempt. Close your sessions when finished.

Tell the observer what took the longest, where you first got stuck and what you would change. Keep wallet keys, codes, receipts, handles and account details private.
