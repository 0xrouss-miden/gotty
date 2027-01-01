# Payment requests from a Miden app

[SDK quickstart](../README.md)

- [Accept a payment request from a Miden dapp](#accept-a-payment-request-from-a-miden-dapp)
- [Let a dapp request a private swap fill](#let-a-dapp-request-a-private-swap-fill)
- [Claim a private payout supplied by an app](#claim-a-private-payout-supplied-by-an-app)
- [Send a private payment to a merchant](#send-a-private-payment-to-a-merchant)
- [Recover a private payment on another device](#recover-a-private-payment-on-another-device)

## Accept a payment request from a Miden dapp

The optional `@gotty/miden/dapp` entry lets an EVM app present a Miden checkout from another origin. The wallet stays in the top-level app. The user first chooses to share the selected Miden address and network with the checkout's origin. They review the actual payment in the wallet host before the EVM spend prompt.

The examples use the Testnet default. For [Mainnet checkout](./networks.md#amounts-and-saved-data) select the same network on the session, host and frame. Disconnect on every change of wallet, network or Guardian. Include deployment, payer and origin in invoice storage. A Testnet permission cannot grant Mainnet access.

Create one host-side journal per connected wallet session. Pass the same instance to the frame and the wallet checkpoint callback. Its IndexedDB rows are shared across tabs. The built-in journal ignores unrelated wallet operations. Keep it connected for the entire wallet session, even when the frame closes. Pass the session returned by this version of `connectMiden`. If your app wraps `authorize` or `resumeSignedApproval`, forward every argument, including the host's checkpoint verifier. The host can keep using its existing checkpoint storage for its own operations.

```ts
import { connectMiden, fromEip1193 } from '@gotty/miden'
import { attachPaymentFrame, createPaymentJournal } from '@gotty/miden/dapp'

const journal = createPaymentJournal()
const session = await connectMiden({
  wallet: fromEip1193({ provider, address }),
  signal: walletLifetime.signal,
  async onOperationUpdate(handle, signal) {
    await journal.onOperationUpdate(handle, signal)
    // Also await any checkpoint storage your app uses for this operation.
  },
})

// In the host's share-address button handler, after the configured iframe has loaded.
const stopSharing = attachPaymentFrame({
  frame: checkoutIframe,
  expectedOrigin: 'https://checkout.example',
  session, journal, signal: walletLifetime.signal,
  onPreparationError: error => ui.explainPaymentFailure(error),
  reviewRequest: (request, signal) => ui.allowPaymentReview(request, signal),
  async confirmPayment({ origin, requestId, review }, signal) {
    return ui.confirmPayment({ origin, requestId, sender: session.address, ...review }, signal)
  },
  confirmApprovalRetry: (payment, signal) => ui.resumeSignedCheckout(payment, signal),
})
// Call stopSharing() when the user disconnects the checkout.
```

Use `onPreparationError` to explain a failure such as insufficient funds in the wallet UI. The host keeps these details local. If a wallet review is already open, finish or cancel it first. The built-in journal checks that the wallet called its checkpoint handler before the spending prompt. Custom journals must persist and check both checkpoints themselves.

For each new order, `reviewRequest` displays the requesting origin, selected account, recipient, amount and asset issuer. Wait for the user's permission to check whether the account can fund that order. The SDK then prepares a fresh proposal and `confirmPayment` shows the exact payment, fee and fee issuer for approval. A user who closes the checkout before deciding can reconnect and review the same order again. The browser supplies the origin and source window. A navigation, wallet switch, or disconnection ends the active grant. A merchant gets its own request status and, when independently verified, the transaction ID and block. The account snapshot, journal, EVM address, and EVM provider stay in the host.

Validate each request ID with `isPaymentRequestId` from `@gotty/miden/dapp` before reserving an order. Use 1–128 characters from `[A-Za-z0-9._:-]`. Keep the same ID and terms when checking an interrupted order.

In the embedded dapp, use the official Miden 0.19.0 send transaction. The amount is a positive, safe JavaScript integer in the asset's base units. This entry supports public fungible P2ID payments on the selected network. Private transfers, recalls and custom transactions have different review and delivery requirements. [Miden send transaction](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts#L6-L35)

```ts
import { Transaction } from '@miden-sdk/miden-wallet-adapter-base'
import { connectPaymentHost } from '@gotty/miden/dapp'

const host = await connectPaymentHost({ hostOrigin: 'https://wallet.example', signal: pageLifetime.signal })
const payment = Transaction.createSendTransaction(host.address, recipient, faucetId, 'public', 10_000)
// Persist a unique request ID with the order before requesting payment.
const status = await host.requestPayment(order.requestId, payment)
// On reload, reconnect from the same origin and account to check this order.
const latest = await host.getPaymentStatus(order.requestId)
```

| Status | Meaning |
| --- | --- |
| `pending` | The host is processing this request or Guardian has a pending operation. |
| `unknown` | The host cannot verify the result, or the payment request timed out after delivery was attempted. Query the original request ID. |
| `denied` | The user declined the payment review in the host. |
| `confirmed` | Guardian confirmed the exact proposal. |
| `included` | The host verified the saved transaction ID and its Miden block. The recipient can claim the P2ID note separately. |
| `expired` or `replaced` | The original transaction expired or another operation took its nonce. |

A single status check that times out rejects with `PaymentHostError` and code `unavailable`. A polling deadline in `waitForPaymentStatus` raises `TimeoutError`. Keep the order and check it again with the original payer when the host is reachable. Only reopen a checkout with the same request ID and original terms. A different payer has a separate journal, so reconcile the original invoice before accepting a new payment.

The optional `confirmApprovalRetry` callback runs in the wallet host when Guardian cannot confirm publication of the signed approval. Show the original order, recipient, amount and fee. An explicit **Resume signed approval** in that same frame grant lets the SDK reconcile and continue once with the signature held in memory. Choosing **Check status only**, closing the frame or reloading leaves the saved order available for lookup. A merchant status query or repeat request cannot trigger this recovery.

The host's IndexedDB journal records an explicit refusal or reserves the approved purchase immediately before the spend signature. It binds the request ID to the merchant origin, selected Miden account, network and a fingerprint of the canonical payment terms. Replaying a known request queries its original operation. Reusing the ID with different terms fails. A wallet or transport error after authorization starts can leave the result unknown. Tabs of the same host share these reservations. An independent device or cleared browser storage has its own journal. For orders that must survive a device change, reconcile the original order in the merchant's backend before offering another payment. [Two-origin example](https://github.com/0xrouss-miden/gotty/tree/main/examples)

When the SDK confirms that the user declined the first spending prompt or canceled Dynamic signing verification before it, the built-in journal closes the exact unsigned reservation as `denied`. A generic wallet rejection or a lost publication reply keeps the original order available for reconciliation. A new purchase requires fresh consent and a new ID.

The host rereads the reservation before a spend signature, relay of the signed approval and submission of the proven transaction. Submission requires the saved transaction ID and expiry. If a running session loses the row or finds a different operation, checkout stops and the merchant can check its order history. A signature or delivery from an earlier step may still exist. After the browser clears all site data and the wallet reconnects, reconciliation requires a record retained elsewhere.

For a checkout submission or resend, the wallet checks the reservation on both sides of a fresh RPC height lookup. The browser and the network update independently. Miden enforces the proof expiry when it receives the transaction.

Revoking the grant ends open dialogs and stops further requests. It cannot revoke an approval already sent. If the second checkpoint fails or a disconnect interrupts signing, keep the original reservation for [reconciliation](./recovery.md#recover-an-operation-after-a-reload). A confirmation whose block falls outside either saved limit remains proposal-only. Require `included` and verify the payment terms before fulfillment.

## Let a dapp request a private swap fill

A marketplace can ask the holder of a connected EVM wallet to accept a funded Miden SWAP offer. The maker has already set the price and the private P2ID return. The marketplace shares the offer file and its original note ID with the wallet host. The maker keeps the separate return file. [Create and share an offer](./swaps.md#create-a-private-swap-offer)

In the wallet's share dialog, let the user choose whether this origin may request private swaps. If they agree, supply the additional permission to `attachPaymentFrame` alongside the public checkout callbacks. Use the same host journal as in the public example.

```ts
const privateSwapFill = {
  confirmDisclosure: ({ origin, requestId, disclosure }, signal) =>
    ui.confirmPrivateDisclosure({ origin, requestId, disclosure }, signal),
  async confirmSwapFill({ origin, requestId, review }, signal) {
    return ui.confirmSwap({ origin, requestId, review }, signal)
  },
  confirmApprovalRetry: (payment, signal) => ui.resumeSignedCheckout(payment, signal),
} satisfies import('@gotty/miden/dapp').PrivateSwapFillPermission

attachPaymentFrame({ ...publicCheckout, privateSwapFill })
```

In the marketplace frame, require the feature before reading the customer's selected file. The capability request contains only the feature name and the connection identifiers. If a 0.9 host declines the feature, the client rejects with `unsupported_feature`. A 0.8 host cannot answer the private handshake, which times out with `unavailable`. The app can still offer its public checkout through a separate user action.

```ts
const host = await connectPaymentHost({
  hostOrigin, signal: lifetime.signal, requiredFeatures: ['privateSwapFill'],
})
if (file.size > 64 * 1024) throw new Error('Choose a single offer file of at most 64 KiB.')
const units = Number(order.receiveAmount)
if (!Number.isSafeInteger(units) || units < 1) throw new Error('Unsupported offer amount.')
const transaction = Transaction.createConsumeTransaction(
  order.receiveFaucetId, order.noteId, 'private', units, new Uint8Array(await file.arrayBuffer()),
)
const status = await host.requestSwapFill(order.requestId, transaction)
// After reload, reconnect with the same account and private capability to query the receipt.
const latest = await host.getPaymentStatus(order.requestId)
```

The adapter's faucet and amount describe what the taker **receives**. The host checks both legs against the standard offer. Before any lookup of this private note, the host displays both assets and the data each service will receive. Guardian gets the input note when the approval is published. With remote proving, the prover receives the transaction witness. The RPC and validators receive the inputs described in the disclosure. The final review shows the maker, what leaves and enters the taker's vault, the private return note ID and the fee. The host already has the file the marketplace chose to send. A marketplace that knows the offer and taker's shared address can correlate the return. [Miden consume transaction](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts) · [SWAP contract](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/asm/standards/notes/swap.masm)

A lookup or note import that has already started can finish when the user closes the frame. The imported offer may remain in the local Miden wallet. Revoking the grant stops subsequent preparation and approval.

Use the same order ID and original offer file across retries. The host stores a fingerprint and the operation handle. Under a public-only grant, a 0.9 host returns `unknown` for a private order. An `included` receipt belongs to the selected taker's transaction. Seeing that somebody consumed the offer is insufficient to identify that taker. The maker separately verifies and claims the return, even from a new device. [Recover the maker's return](./swaps.md#recover-the-return-on-another-device)

## Claim a private payout supplied by an app

A marketplace, game or exchange can deliver a private Miden P2ID note to its customer, then let the customer claim it with their connected EVM wallet. The app supplies the original Miden `NoteFile` or serialized private `Note`, its canonical note ID, the fungible token’s faucet ID and its amount in base units. A wallet host from 0.14 accepts both encodings. Hosts from 0.10 through 0.13 accept `NoteFile`. This also works for a payout sent to an existing account while the user was on another device. The recipient needs access to the file. [How Darwin settles with Bread](https://docs.darwin.market/miden/wallets) · [Miden P2ID contract](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/asm/standards/notes/p2id.masm)

In the wallet host, let the user grant the merchant origin permission to request private payouts. Use the same journal as for public checkouts. Show the receiving account, gross credit, token issuer and native fee. For a USDCx payout, also show the amount remaining after the fee.

```ts
const privateP2idClaim = {
  confirmDisclosure: (request, signal) => ui.showPayoutDisclosure(request, signal),
  async confirmClaim({ origin, requestId, review }, signal) {
    return ui.confirmPayout({ origin, requestId, review }, signal)
  },
  confirmApprovalRetry: (request, signal) => ui.resumeSignedCheckout(request, signal),
} satisfies import('@gotty/miden/dapp').PrivateClaimPermission

attachPaymentFrame({ ...publicCheckout, privateP2idClaim })
```

In the merchant's claim button handler, negotiate the capability before reading or sending the file. Persist the original order ID in the app's normal order system.

```ts
import { Transaction } from '@miden-sdk/miden-wallet-adapter-base'
import { connectPaymentHost, PaymentHostError } from '@gotty/miden/dapp'

const host = await connectPaymentHost({
  hostOrigin, signal: lifetime.signal, requiredFeatures: ['privateP2idClaim'],
})
if (file.size === 0 || file.size > 64 * 1024) throw new Error('Choose a Miden note file of at most 64 KiB.')
const units = Number(payout.amount)
if (!Number.isSafeInteger(units) || units < 1) throw new Error('This amount exceeds the adapter range.')
const transaction = Transaction.createConsumeTransaction(
  payout.faucetId, payout.noteId, 'private', units, new Uint8Array(await file.arrayBuffer()),
)
try {
  showOrder(await host.requestPrivateClaim(payout.requestId, transaction))
} catch (error) {
  if (!(error instanceof PaymentHostError) || error.code !== 'note_unavailable') throw error
  showPayoutUnavailable()
}
// After reload, reconnect with the same account and permission. A status check needs only the order ID.
const receipt = await host.getPaymentStatus(payout.requestId)
```

The wallet reads the note locally and checks that it targets the selected account and carries the stated token and amount. A full note also binds its sender and ID locally. An Expected file acquires its authenticated sender and ID from the inclusion record. If the user consents, the RPC receives the note ID, its inclusion block and a 16-bit nullifier prefix. The wallet verifies the inclusion proof and matches the full nullifier locally. Guardian receives the complete input note with the spend approval. Validators receive the transaction inputs. In remote mode the prover also receives the witness. Importing the note can make it available in the wallet even if the user later declines the spend. [Miden nullifier queries](https://github.com/0xMiden/rust-sdk/blob/v0.17.5/crates/rust-client/src/rpc/mod.rs#L553-L574)

A `note_unavailable` response means the host found the note awaiting inclusion or already consumed after the user allowed the lookup. Another device can consume the note while the user is reading the review. If the wallet had already assigned an operation to this order, the merchant can still check its receipt by the original request ID. An `included` receipt identifies the claim made for this order. A merchant can check its delivery record and let the user try the same ID and original file once funding is confirmed. A different file encoding, issuer or amount changes the order fingerprint. Keep note files in the parties' chosen private channel. The standard Miden 0.17.5 note transport sends their contents to its operator. [Miden note transport](https://github.com/0xMiden/rust-sdk/blob/v0.17.5/crates/rust-client/src/note_transport/mod.rs#L83-L115)

An app that owns the wallet UI can call `session.preparePrivateClaim` directly. Its `amount` is a `bigint` in base units. `PrivateClaimUnavailableError.reason` distinguishes `awaiting-inclusion` from `consumed` for the host. A review names the authenticated creator in `senderId`, the target in `recipientId` and the asset issuer in `faucetId`.

```ts
const review = await session.preparePrivateClaim({
  noteId: payout.noteId, noteBytes, faucetId: payout.faucetId, amount: payout.amount,
  signal: screenLifetime.signal,
  confirmDisclosure: (details, signal) => ui.showPayoutDisclosure(details, signal),
})
if (await ui.confirmPayout(review, screenLifetime.signal)) {
  await session.authorize(review.id, screenLifetime.signal)
} else {
  session.cancelReview(review.id)
}
```

## Send a private payment to a merchant

A checkout can request a private P2ID for one fungible asset. The paying wallet chooses the merchant origin **and its Miden recipient**. Configure the recipient from your merchant integration or an invoice your host has verified. The Miden adapter carries the selected payer, recipient, faucet and integer amount. [Official Miden transaction](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts#L121-L138)

In the wallet host, use the same session and approval journal as the public checkout. Configure an outbox to keep the original note. It saves the file before the EVM spend prompt. The financial approval and the later decision to share that file both identify the requesting merchant.

```ts
import { attachPaymentFrame, createPrivatePaymentOutbox } from '@gotty/miden/dapp'

const outbox = createPrivatePaymentOutbox()
attachPaymentFrame({
  ...checkoutHostOptions,
  privateP2idSend: {
    recipientId: merchant.midenAddress,
    outbox,
    confirmDisclosure: (request, signal) => ui.reviewPrivateServices(request, signal),
    async confirmPayment({ origin, requestId, review }, signal) {
      return ui.confirmPrivateSend({ origin, requestId, review }, signal)
    },
    confirmDelivery: (request, signal) => ui.shareFundedFile(request, signal),
  },
})
```

In the merchant's frame, negotiate `privateP2idSend` and keep the original invoice ID. Request funding when the customer chooses to pay. Request the file when they choose to deliver it. Before returning from `persistOriginal`, commit the note ID and bytes to storage from which the merchant can retrieve them. A repeated delivery of the identical file for that order should succeed.

```ts
import { connectPaymentHost } from '@gotty/miden/dapp'
import { Transaction } from '@miden-sdk/miden-wallet-adapter-base'

const payer = await connectPaymentHost({
  hostOrigin: expectedWalletOrigin, signal, requiredFeatures: ['privateP2idSend'],
})
const payment = Transaction.createSendTransaction(
  payer.address, invoice.recipient, invoice.faucetId, 'private', invoice.baseUnits,
)
const status = await payer.requestPrivatePayment(invoice.id, payment)
showPaymentStatus(status)

// From the separate receive action, including after reconnecting to the same order.
const delivery = await payer.receivePrivatePayment(invoice.id, async ({ noteId, bytes }, signal) => {
  await merchantInbox.saveOriginal({ invoiceId: invoice.id, payer: payer.address, noteId, bytes }, signal)
})
showFileDelivery(delivery.state)
```

| What the app wants to know | Evidence |
| --- | --- |
| Did this checkout payment land? | `getPaymentStatus(id)` can return `included` with its transaction ID and block. A status read sends zero file bytes. |
| Does the merchant have the file? | `receivePrivatePayment` returns `acknowledged` after the receiving callback completes and the wallet host records the acknowledgement. If storage fails, the callback's error reaches the caller. A lost reply can return `unavailable`. Repeat the receive action with the same invoice ID. |
| Can the host release the file yet? | `awaiting-funding` means the saved note lacks an exact funding receipt. An unavailable file, grant or connection can return `unavailable`. The app can reconnect, recover its saved copy and check again. |
| Did the recipient collect the funds? | The merchant opens its receiving account and claims the original file. Its claim has its own approval, fee and receipt. A refund requires a separately approved payment from the merchant. |

The payer’s outbox and the merchant’s inbox each hold private note material. The built-in outbox stores the original in the host origin's IndexedDB, accessible to code on that origin. The merchant selected for delivery can read the amount, issuer, recipient and note details. The wallet also discloses the configured Guardian, prover, RPC and validator roles before preparing the spend. The file crosses to the granted merchant frame only after the wallet verifies funding and the user approves that delivery. The host keeps its original after acknowledgement. [Run both sides of the checkout](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md) · [Private payment service disclosures](./private-notes.md#deliver-a-private-payment)

### Recover a private payment on another device

A second device can open the same payer account with its EVM wallet. To deliver a previous payment, it also needs the original private file and its operation handle. Keep those together in the host’s protected backup. For merchant orders, retain the authenticated origin, network, payer, request ID and fingerprint associated with the file. The signed transfer commits to its on-chain terms. The link to the merchant's off-chain invoice comes from your saved order.

```ts
const receipt = await session.getPrivateSendReceipt({
  operation: backup.operation,
  file: backup.file,
  signal: walletLifetime.signal,
})
if (receipt) showFunding(receipt.txId, receipt.block, receipt.noteId)
```

This read accepts the handle saved before the EVM signature. It validates the file locally, reconstructs the transaction from the canonical Guardian account change and finds that account's transaction on the RPC. A file with an inclusion proof identifies the block to check. For an original saved before funding, the search starts at the signed anchor and stops at the signed approval expiry when present. Older approvals without an expiry can be searched in pages and canceled with `signal`. The RPC receives account and block queries. The file, note ID and nullifier stay on the device during the receipt lookup. A valid but unconfirmed payment returns `null`. Invalid or mixed backups can reject. A service failure can be retried from the same backup. A note that has already been claimed still has a funding receipt.

The default journal and outbox share rows across tabs in the same browser. To support simultaneous checkout on multiple devices, a host can supply an authenticated shared journal and outbox for its user. Their first reservation for an order or proposal must be atomic, and `save` must resolve after the original is durable. Restore from a trusted backup when the original browser data is gone. Opening an account on a fresh device recovers its on-chain state. Recovering a private file requires one of the retained copies. [Account sessions on two devices](./wallet.md#use-the-same-account-on-two-devices) · [Darwin's private file delivery](https://docs.darwin.market/developers/client-notes#the-durable-handoff)

If a new device has the authenticated outbox and an empty journal, the same merchant can call `getPaymentStatus(invoice.id)` to verify funding. This also recovers the block when the journal has only the proposal confirmation. The wallet checks the granted recipient and any transaction ID and expiry recorded for that order. The status read returns the receipt without delivering the file or opening a wallet prompt. The merchant calls `receivePrivatePayment` separately to obtain its copy.
