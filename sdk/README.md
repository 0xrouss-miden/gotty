# @gotty/miden

Give an existing EVM user a Miden Testnet account. Your app keeps its login, wallet picker and UI. The selected wallet signs EIP-712 messages. Guardian stores the account state and co-signs transactions. Users can come back on another device with the same EVM key.

**Browser SDK · Testnet · Private development build 0.24.0-dev.12.** Use this build for current testnet sync. The [0.23.0 release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.23.0) predates the validator change. It cannot read the current chain and lacks the new `@gotty/miden/operations` entry. [Upgrade notes](./guides/wallet.md#upgrade-from-0230)

**Unreleased network support.** In a new build from this tree, use [the network and Guardian guide](./guides/networks.md) to check Mainnet without a wallet, isolate records and dapp permissions, or change Guardian with a recoverable private backup. Testnet remains the default. Mainnet fund movement still requires production approval. The retained dev.12 archive lacks these additions.

If you are [upgrading from dev.3](./guides/wallet.md#upgrade-from-dev3), refresh the Guardian and Miden dependencies. Keep the same public imports, saved operation handles and original note files. The internal modules have moved since dev.1. Import only the public paths in the package’s `exports` map.

For private payments, swaps and candidate recovery, the SDK captures `confirmDisclosure`, `saveNoteFile`, `saveOfferFiles` and `saveCheckpoint` when you start the operation. If you provide a method, `this` is the original options object. Use the details passed to the method to show the reviewed terms. Your app can change its own state while the wallet is open.

## Install in another app

With Node.js 22.13+ on the 22.x line or Node.js 24+, run `npm ci` and `npm run pack:sdk` in the Gotty repository. Copy `sdk/gotty-miden-0.24.0-dev.12.tgz` to your app's `vendor/` directory. In the app, run

```sh
npm install ./vendor/gotty-miden-0.24.0-dev.12.tgz
mkdir -p src
cp node_modules/@gotty/miden/guides/first-payment.ts src/first-payment.ts
```

Keep the archive available to CI alongside the lockfile. npm installs the pinned Miden JS 0.19.2 and OpenZeppelin 0.22.0 client peers. Follow the [Vite](./guides/wallet.md#configure-vite) or [Next.js](./guides/wallet.md#nextjs-app-router) setup. React and login providers are optional.

## Connect an existing wallet

Start from a user action with the Ethereum address and provider already selected in your app.

```ts
import { formatAmount, fromEip1193 } from '@gotty/miden'
import { openPayments } from './first-payment'

const lifetime = new AbortController()
const wallet = fromEip1193({ provider, address })
const payments = await openPayments(wallet, lifetime.signal)
const { session } = payments
const state = await session.refresh()
showAccount(session.address, formatAmount(state.balance))
```

`showAccount` and the other UI functions below belong to your app. [Open the example source](./guides/first-payment.ts) to see the `connectMiden` call, the two storage checkpoints and the receipt check. For a balance-only view, call `connectMiden({ wallet, signal: lifetime.signal })` directly.

Any compatible EIP-1193 provider can supply `eth_accounts` and `eth_signTypedData_v4`. For a wallet client or signing service that returns a recoverable signature for the selected address, use this alternative input.

```ts
import { fromTypedDataSigner } from '@gotty/miden'

const wallet = fromTypedDataSigner({
  address,
  signTypedData: data => walletClient.signTypedData({ ...data, account: address }),
})
```

Reown, Privy and Dynamic are examples. A [signing callback](./guides/wallet.md#use-a-server-backed-signer) can call your backend while Miden runs in the browser. The full SDK lifecycle on Node, contract-only signatures and passkeys remain outside the verified path. [Wallet setup and signature prompts](./guides/wallet.md)

## Send USDCx and claim notes

Use a funded testnet account and a second Miden address. `session.address` is the receiving address. `session.id` identifies the account for recovery. The default asset is USDCx with six decimals. Leave enough for the fee and show both the amount and fee in the review. The example sends a **public** note and uses the remote prover by default.

```ts
const review = await payments.prepare(recipientMidenAddress, '0.01')
if (await confirmWithUser(review)) {
  await rememberOrder(session.id, review.id)
  await session.authorize(review.id)
  const result = await payments.check(review.id)
  if (result.status === 'included') showReceipt(result.receipt)
  else showStatus(result.status)
} else {
  session.cancelReview(review.id)
}
```

`rememberOrder` saves the proposal ID with your order before approval. After `authorize` returns, check inclusion. Only `included` in this example identifies the exact transaction and block. A timeout or missing reply leaves the outcome unresolved. Check the same ID again before considering a new payment. [Recover a payment or retry the original operation](./guides/recovery.md)

On the receiving account, refresh and let the user select a public note from `state.notes`. Call `session.prepareClaim(note.id)`, show its review and follow the same authorization and receipt steps. The claim credits the vault. [Send, claim and recover public payments](./guides/payments.md)

## Reconnect and close

On logout, a wallet switch or teardown, call `lifetime.abort()` and `await session.close()`. From a fresh browser, connect with the same key and Guardian. Supply the previous ID as the third argument to `openPayments` to select that exact account. [Handling multiple accounts and concurrent sessions](./guides/wallet.md#recover-or-choose-an-account)

The example uses `sessionStorage` for one tab. For a server-backed order, copy the [durable payment example](./guides/durable-payment.ts). Bind its store to the signed-in customer and save one reservation per order before signing. Omit `confirm` on reload to check status without offering another payment. Another device needs access to your app's saved operation handle to look up a payment. Private notes also need their original files and confidential delivery. Keep these records private.

If the payer is still connected, use `checkSavedOrder(session, order, store, signal)` from the durable example for a read-only check. The host keeps the session open. An interrupted approval may still hold a signature. [Recover the original payment](./guides/recovery.md) before considering a new purchase.

## Guides

| Task | Guide |
| --- | --- |
| Connect your wallet, handle prompts or choose local proving | [Wallet setup](./guides/wallet.md) |
| Watch balances and page through history | [Account reads](./guides/account.md) |
| Transfer USDCx or another fungible asset | [Payments](./guides/payments.md) |
| Send or claim private notes, multiple assets or a standard NFT | [Private notes](./guides/private-notes.md) |
| Verify an inclusion, recover a stalled order or resume a signed approval | [Recovery](./guides/recovery.md) |
| Accept requests from a separate dapp with explicit consent | [Checkout](./guides/checkout.md) |
| Integrate with Miden's `WalletProvider` | [React adapter](./guides/react.md) |
| Make, fill or recover a private swap | [Swaps](./guides/swaps.md) |
