# React wallet integration

[SDK quickstart](../README.md)

- [Use Miden's React WalletProvider in a checkout](#use-midens-react-walletprovider-in-a-checkout)
- [Share fungible balances with useWallet](#share-fungible-balances-with-usewallet)
- [Read the public note for a purchase](#read-the-public-note-for-a-purchase)
- [Claim a private payout with useWallet](#claim-a-private-payout-with-usewallet)
- [Pay a merchant privately with useWallet](#pay-a-merchant-privately-with-usewallet)

## Use Miden's React WalletProvider in a checkout

A Miden dapp embedded in an EVM app can use its existing `WalletProvider` and `useWallet` for a public P2ID payment. The EVM app opens the selected wallet's Miden account and grants its address to the checkout frame with `attachPaymentFrame`. The user chooses when to connect and approve a payment. [Set up the wallet host](./checkout.md#accept-a-payment-request-from-a-miden-dapp) · [Run the two-origin React example](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#use-the-miden-react-walletprovider-for-a-public-purchase)

These examples default to Testnet. For [Mainnet integration checks](./networks.md#amounts-and-saved-data), pass `network: 'mainnet'` to both `GottyWalletAdapter` and the host's `attachPaymentFrame`. Use `WalletAdapterNetwork.Mainnet` when connecting. When the user changes networks, close the current connection, clear the former account and balances, and create a new adapter with a fresh host grant. Persist each invoice with the network and genesis supplied to its reservation callback.

In the merchant app, install the adapter's peer alongside your Miden React dependencies.

```sh
npm install --save-exact @miden-sdk/miden-wallet-adapter-base@0.19.0 @miden-sdk/miden-wallet-adapter-react@0.19.0 @miden-sdk/react@0.19.0
```

In a checkout that delegates execution to its wallet host, point the **merchant's Vite build** at Miden's lazy entry. This keeps the WASM download in the wallet host. The reference React app uses TypeScript strict mode with `skipLibCheck: true` for its dependencies. The standalone SDK quickstart is also checked with `skipLibCheck: false`. [Miden's eager and lazy entries](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/README.md#timing-model--eager-vs-lazy) · [Example configuration](https://github.com/0xrouss-miden/gotty/blob/main/examples/vite.config.ts)

```ts
// vite.config.ts for the merchant origin
import { defineConfig } from 'vite'

export default defineConfig({
  build: { target: 'esnext' },
  worker: { format: 'es' },
  resolve: {
    dedupe: ['@miden-sdk/miden-sdk'],
    alias: [{ find: /^@miden-sdk\/miden-sdk$/, replacement: '@miden-sdk/miden-sdk/lazy' }],
  },
  optimizeDeps: {
    exclude: ['@gotty/miden', '@miden-sdk/miden-sdk', '@openzeppelin/miden-multisig-client'],
    include: ['eventemitter3', 'react/jsx-dev-runtime'],
  },
})
```

Use `isPaymentRequestId(id)` from `@gotty/miden/dapp` before reserving an invoice. IDs use 1–128 characters from `[A-Za-z0-9._:-]`.

Create one adapter per host origin and mount the official provider. Your app supplies a stable ID for the user's active invoice. Save the ID, payer, recipient, issuer and base units before sending the request. Two purchases of the same item have distinct IDs. The callback receives the public transfer and the connection’s abort signal, so your invoice store can verify the terms and stop when the wallet disconnects.

```tsx
import { GottyWalletAdapter } from '@gotty/miden/wallet-adapter'
import { AllowedPrivateData, PrivateDataPermission, WalletAdapterNetwork } from '@miden-sdk/miden-wallet-adapter-base'
import { WalletProvider } from '@miden-sdk/miden-wallet-adapter-react'

const adapter = new GottyWalletAdapter({
  hostOrigin: config.walletOrigin,
  getRequestId: (payment, signal) => invoices.idForSavedPurchase(payment, signal),
})
const wallets = [adapter]

export function App() {
  return <WalletProvider wallets={wallets} autoConnect={false} network={WalletAdapterNetwork.Testnet}
    privateDataPermission={PrivateDataPermission.UponRequest} allowedPrivateData={AllowedPrivateData.None}>
    <Checkout />
  </WalletProvider>
}
```

Use the provider's wallet selection and connect actions to choose Gotty. In the payment button’s handler, use the connected `address` and `requestTransaction` from `useWallet()`. `requestSend` also accepts the corresponding public send payload. Both return a Miden transaction ID once the host has verified its inclusion.

```ts
import { GottyPaymentStatusError } from '@gotty/miden/wallet-adapter'
import { Transaction } from '@miden-sdk/miden-wallet-adapter-base'

const tx = Transaction.createSendTransaction(address, invoice.recipient, invoice.faucetId, 'public', invoice.baseUnits)
try {
  const txId = await requestTransaction(tx)
  await invoices.saveIncludedHash(invoice.id, txId)
} catch (error) {
  if (!(error instanceof GottyPaymentStatusError)) throw error
  await invoices.saveStatus(error.requestId, error.status)
}

// From the status action, including after reload and reconnection with the original payer.
const status = await adapter.getPaymentStatus(invoice.id)
if (status.status === 'included') showReceipt(status.txId, status.block)
```

A pending payment, a proposal confirmation without a transaction hash, or an unknown outcome can be checked using the same invoice ID. The status error also distinguishes a denial, an expiry and a replaced proposal. Reading the invoice never starts a payment. Keep a previously verified hash if a later read is unavailable. After the host revokes the grant, the provider clears the connected address. A direct `connectPaymentHost` caller can observe the returned connection’s `signal` to do the same.

To keep checking a pending or confirmed invoice, use the same order ID and cancel on disconnect or navigation. This helper retries busy reads and unresolved results for up to 90 seconds by default. A `TimeoutError` leaves the order open for another status check.

```ts
import { waitForPaymentStatus } from '@gotty/miden/dapp'

const result = await waitForPaymentStatus(id => adapter.getPaymentStatus(id), invoice.id, { signal })
if (result.status === 'included') showReceipt(result.txId, result.block)
else showDecision(result.status)
```

The default adapter exposes address sharing, public payments and invoice status. Its `publicKey` is `null`. The merchant can also enable public output lookup, private payout claims, private purchases to its receiving account and consented fungible balance reads. The host grants the requested capabilities together. The React hook exposes the official wallet methods. For private purchases, the merchant uses its concrete adapter instance to receive the funded file. [Official provider capabilities](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/react/WalletProvider.tsx#L324-L451)

### Share fungible balances with useWallet

With Gotty 0.17 or later on both origins, a Miden app can call the official `useWallet().requestAssets()` to ask for the connected account's entire fungible vault. Each call needs the user's approval in the EVM wallet host. The site receives each faucet ID and its exact balance, including unknown currencies, and can keep a copy. Notes, NFT holdings, symbols and transaction history are outside this permission. [Miden adapter permissions](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/skills/wallet-adapter-integration/SKILL.md#L175-L191)

In the wallet host, grant the loaded frame access from a user action. A balance-only frame needs the selected account session, its expected origin and a disclosure prompt.

```ts
import { attachPaymentFrame } from '@gotty/miden/dapp'

const revoke = attachPaymentFrame({
  frame, expectedOrigin: appOrigin, signal: frameLifetime.signal, session,
  fungibleAssets: {
    confirmDisclosure: ({ origin, address, network }, signal) =>
      askToShareAllBalances({ origin, address, network }, signal),
  },
})
```

Show the requesting origin, selected account and network in the wallet host's prompt. Resolve it with the user's decision and close it when the signal aborts. The host checks the account with Guardian and the testnet RPC after approval. Calling `revoke()`, navigating the frame or closing the session ends the grant. A service may finish a request it already received. The site can retain balances it received before revocation.

In the Miden app, create one adapter for the wallet host and mount it with the testnet permission settings below. This configuration enables balance requests without requiring invoice storage.

```tsx
import { useEffect, useState } from 'react'
import { GottyWalletAdapter } from '@gotty/miden/wallet-adapter'
import { AllowedPrivateData, PrivateDataPermission, WalletAdapterNetwork, type Asset } from '@miden-sdk/miden-wallet-adapter-base'
import { WalletProvider, useWallet } from '@miden-sdk/miden-wallet-adapter-react'

const adapter = new GottyWalletAdapter({ hostOrigin: 'https://wallet.example', fungibleAssets: true })
const wallets = [adapter]
const scope = [PrivateDataPermission.UponRequest, WalletAdapterNetwork.Testnet, AllowedPrivateData.Assets] as const

export function BalancesApp() {
  return <WalletProvider wallets={wallets} autoConnect={false}
    privateDataPermission={scope[0]} network={scope[1]} allowedPrivateData={scope[2]}>
    <Balances />
  </WalletProvider>
}

function Balances() {
  const { address, connected, connecting, wallet, select, connect } = useWallet()
  const [error, setError] = useState('')
  useEffect(() => { if (!wallet) select(adapter.name) }, [wallet, select])
  if (connected && address) return <BalanceButton key={address} />
  return <>
    <button disabled={!wallet || connecting} onClick={() => {
      setError('')
      void connect(...scope).catch(() => setError('Could not connect to the wallet host.'))
    }}>Connect wallet host</button>
    {error && <p role="alert">{error}</p>}
  </>
}

function BalanceButton() {
  const { requestAssets } = useWallet()
  const [rows, setRows] = useState<Asset[]>()
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  async function read() {
    if (!requestAssets || reading) return
    setReading(true)
    setRows(undefined)
    setError('')
    try { setRows(await requestAssets()) }
    catch (cause) {
      setError(cause instanceof Error && cause.name === 'WalletPrivateDataPermissionError'
        ? 'The user declined to share balances.' : 'Balances are unavailable.')
    } finally { setReading(false) }
  }
  return <>
    <button disabled={!requestAssets || reading} onClick={() => void read()}>Request balances</button>
    {error && <p role="alert">{error}</p>}
    {rows?.length === 0 && <p>No fungible assets.</p>}
    {rows && rows.length > 0 && <ul>{rows.map(({ faucetId, amount }) =>
      <li key={faucetId}>{faucetId} · {amount} {amount === '1' ? 'base unit' : 'base units'}</li>)}</ul>}
  </>
}
```

Replace `https://wallet.example` with the exact origin that embeds the Miden app. Each balance request prompts again. Connecting and sharing balances use the host's existing Miden session and require zero spending signatures. To match the issuer to a token in your app, use `toTestnetAccountId(row.faucetId)`. Its integer balance is `BigInt(row.amount)`. Use `row.faucetId` directly as the issuer in a Miden send or consume request whose amount fits the official adapter's safe integer range. [Runnable example](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#read-fungible-balances-with-the-miden-react-walletprovider) · [React component](https://github.com/0xrouss-miden/gotty/blob/main/examples/adapter-checkout/FungibleBalances.tsx)

### Read the public note for a purchase

Enable `publicPaymentOutput` in the wallet host when granting a merchant access to the output of its own public payments. In the merchant, supply a lookup for an existing invoice. Scope that lookup to the configured wallet host, selected payer and transaction hash. The same browser can then retrieve a purchased note after reloading and reconnecting, including after the recipient has claimed it. The host needs its own original invoice reservation. A fresh device needs authenticated host-side records to establish that the purchase belongs to the merchant. [Runnable example](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#use-the-miden-react-walletprovider-for-a-public-purchase)

```ts
// In the wallet host, when the user shares their account with this merchant.
attachPaymentFrame({ ...checkoutHostOptions, publicPaymentOutput: true })

// In the merchant's React app, register this adapter with WalletProvider.
const adapter = new GottyWalletAdapter({
  hostOrigin,
  getRequestId: (payment, signal) => invoices.idForSavedPurchase(payment, signal),
  publicPaymentOutput: {
    async findInvoice(txHash, payer, signal) {
      const invoice = await invoices.findByHash({ hostOrigin, payer, txHash }, signal)
      if (!invoice) return
      return {
        requestId: invoice.id,
        transaction: Transaction.createSendTransaction(payer, invoice.recipient, invoice.faucetId, 'public', invoice.baseUnits),
      }
    },
  },
})
```

Use the `waitForTransaction` from `useWallet()` after `requestSend` or `requestTransaction` returns an included hash, or after a status read recovers that hash. It returns the official `{ txHash, outputNotes }` result with one Miden `Note` for the purchase. The host checks any transaction fee as part of the signed payment. The merchant downloads Miden WASM when it first decodes an authorized note. Connecting, paying and checking status keep using the lightweight checkout. [Miden adapter return type](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/types.ts#L60-L66) · [Bread’s handling of payment and fee outputs](https://github.com/0xMiden/wallet/blob/52d937c5bf65e6a8ccbe4d2abf5809321f89be4f/src/lib/miden/transaction/helper.ts#L1394-L1431)

```ts
// In an action handler with the original invoice and its saved hash.
if (waitForTransaction) {
  try {
    const result = await waitForTransaction(invoice.txHash, 30_000)
    const [note] = result.outputNotes
    try {
      const id = note.id()
      try { await invoices.saveOutputId(invoice.id, result.txHash, id.toString()) }
      finally { id.free() }
    } finally { note.free() }
  } catch (error) {
    if (!(error instanceof GottyPaymentOutputError)) throw error
    showInvoiceWithOutputUnavailable(error.txHash, error.reason)
  }
}
```

Import `GottyPaymentOutputError` from `@gotty/miden/wallet-adapter`. A failed read retains the hash passed to that call and distinguishes `unavailable`, `timeout` and `disconnected`. Keep the purchase receipt and let the user retry reading its output. Calling before connection raises the official `WalletNotConnectedError`. The caller's timeout is in milliseconds and defaults to 60,000. It covers the invoice lookup, the host request and note decoding. The host allows up to eight output reads at once per grant and bounds each exchange to 60 seconds, even if the caller sets a longer timeout. Reading the output never requests a spend signature. Guardian receives the payer and operation nonce. The host uses the RPC to verify the transaction in its signed block window. The note ID and nullifier stay out of those RPC lookups.

A wallet app that owns the Miden session can read its own outgoing public P2ID directly. Save the operation from `onOperationUpdate` with its transaction ID and expiration block, together with the original payment terms. The result contains the block, transaction ID, note ID and serialized `Note` bytes. A `null` result leaves the payment available for a later lookup.

```ts
const output = await session.getPublicPaymentOutput({
  operation: savedOperation, txId: invoice.txHash, recipientId: invoice.recipient,
  faucetId: invoice.faucetId, amount: BigInt(invoice.baseUnits), signal: view.signal,
})
if (output) showVerifiedPayment(output.txId, output.block, output.noteId)
```

### Claim a private payout with useWallet

Use this when an app already holds a private P2ID payout for the connected user. The payout must contain one fungible asset. The wallet verifies its creator, recipient, issuer, amount and network fee before requesting the user’s EVM spend signature. Give the merchant the `privateP2idClaim` permission when attaching its frame and keep the disclosure and approval prompts in the wallet host. [Host setup and service disclosures](./checkout.md#claim-a-private-payout-supplied-by-an-app) · [Runnable React example](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#claim-a-private-payout-with-the-miden-react-walletprovider)

In the merchant, add a payout reservation callback to the same adapter you pass to `WalletProvider`. It receives the connected account and faucet as hex IDs, the note ID, the positive amount in base units, and a signal that aborts when the wallet connection ends. Commit an opaque request ID in your order system before returning it. Scope the payout to the host, network, recipient account and note ID. Keep the original file available for an explicit retry. The callback receives only the terms.

```ts
const adapter = new GottyWalletAdapter({
  hostOrigin,
  getRequestId: (purchase, signal) => invoices.idForSavedPurchase(purchase, signal),
  privateP2idClaim: {
    getRequestId: (claim, signal) => payouts.reserve(hostOrigin, 'testnet', claim, signal),
  },
})
```

In a component, read `requestConsume` from `useWallet()`. Call it from the user’s claim action. The official constructor takes a `Uint8Array` and puts its base64 representation in the payload. The host checks a pushed `Note` or `NoteFile` up to 64 KiB against the original note ID. The amount must be a positive safe integer. The connected user can decline the disclosure before any RPC lookup of the private note.

```ts
import { ConsumeTransaction } from '@miden-sdk/miden-wallet-adapter-base'
import { GottyPaymentStatusError, GottyPrivateClaimUnavailableError } from '@gotty/miden/wallet-adapter'

type Payout = { id: string; faucetId: string; noteId: string; baseUnits: bigint; originalBytes: Uint8Array }

async function claimPayout(payout: Payout) {
  if (!requestConsume) return
  const units = Number(payout.baseUnits)
  if (!Number.isSafeInteger(units) || units < 1) throw new RangeError('Check the payout amount.')
  const payload = new ConsumeTransaction(payout.faucetId, payout.noteId, 'private', units, payout.originalBytes)
  try {
    const txId = await requestConsume(payload)
    await payouts.saveIncludedHash(payout.id, txId)
  } catch (error) {
    if (error instanceof GottyPrivateClaimUnavailableError) {
      showPayoutUnavailable(error.requestId)
    } else if (error instanceof GottyPaymentStatusError) {
      await payouts.saveStatus(error.requestId, error.status)
    } else {
      throw error
    }
  }
}
```

The same grant accepts `requestTransaction(Transaction.createConsumeTransaction(faucetId, noteId, 'private', units, bytes))`. The two methods return the hash only when the host verifies this order’s inclusion. After reconnecting, call `adapter.getPaymentStatus(savedRequestId)` to read the receipt without sending the private file again. A response of `note_unavailable` means the note could not be claimed. Confirm credit from the order’s included transaction and block. Another device may already have consumed the note. For a retry of the original request, supply the exact bytes you first shared. [Miden adapter types](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts#L36-L62) · [Bread’s handling of carried note bytes](https://github.com/0xMiden/wallet/pull/1463)

If the host can tell locally that the file, issuer or amount does not match, a 0.14 host rejects the call and records a denial before authorization. A status check on that request ID returns `denied`. The app can then offer to correct the input and start a new order. Keep the declined order and its receipt history. The example reserves a new ID only if every prior attempt for that note was declined and has no financial receipt. Older hosts may return `unknown` after rejecting invalid data.

An Expected file can omit its creator. If the file’s details and the metadata supplied by the RPC do not establish the note’s identity, the host keeps the original order available. After checking its status, the user can re-open that order with its exact original bytes. If the wallet asks to look up the note, declining that disclosure records a refusal without a second note lookup or spend signature. A financial operation already recorded for the order returns its existing status. [How the wallet authenticates a private note](./checkout.md#claim-a-private-payout-supplied-by-an-app)

### Pay a merchant privately with useWallet

Use this when the checkout controls a known Miden receiving account and can keep the original private note. Register a `GottyWalletAdapter` with Miden's `WalletProvider`. In the wallet host, configure the same receiving account for this merchant origin, a durable outbox and the payment and file-delivery reviews. [Configure the wallet host](./checkout.md#send-a-private-payment-to-a-merchant) · [Run the React checkout](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#pay-a-merchant-privately-with-the-miden-react-walletprovider)

```ts
const adapter = new GottyWalletAdapter({
  hostOrigin,
  getRequestId: (purchase, signal) => publicInvoices.reserve(purchase, signal),
  privateP2idSend: {
    recipientId: merchant.midenAddress,
    getRequestId: (purchase, signal) => privateInvoices.reserveSelectedOrder(purchase, signal),
  },
})
```

The host and merchant need Gotty 0.15 or later for this connection. The merchant requests its configured recipient in the handshake. The host checks it against its own grant before sharing the payer address. An older host can time out during connection. The upgraded host can still read its existing private payment journal and outbox from 0.11.

Store invoices and private files under the host origin, network, payer, merchant recipient and invoice ID. Apply the same key when reading, acknowledging or downloading a note. `toTestnetAccountId(address)` from `@gotty/miden/dapp` normalizes a testnet AccountId address or its 15-byte hexadecimal ID to lowercase hex without loading WASM. Use it for both the payer and recipient in storage keys. The wallet verifies the native account ID when preparing the operation.

```ts
import { SendTransaction } from '@miden-sdk/miden-wallet-adapter-base'

// In the Pay action, using requestSend and address from useWallet().
const txId = await requestSend(new SendTransaction(
  address, invoice.recipient, invoice.faucetId, 'private', invoice.baseUnits,
))
await privateInvoices.recordFunding(invoice.id, txId)

// In a separate Receive private note action, after restoring the original invoice.
const receive = adapter.receivePrivatePayment
if (receive) {
  const delivery = await receive(invoice.id, (file, signal) =>
    inbox.saveOriginal(invoice, file.noteId, file.bytes, signal))
  showDelivery(delivery.state)
}
```

Resolve `getRequestId` after durably saving the immutable invoice and its unique ID. Two purchases of the same item need distinct IDs. Both `requestSend` and `requestTransaction(Transaction.createSendTransaction(...))` return the transaction hash once funding is included. For a pending or unknown result, check the original ID with `adapter.getPaymentStatus`. A status read and a public `waitForTransaction` lookup transfer zero private files.

The host asks again before releasing the file. The merchant's save callback must commit the exact bytes before returning. If that save fails or the acknowledgement is lost, keep the financial receipt and repeat **Receive private note** for the same invoice. An acknowledgement establishes delivery to the merchant's store. Claiming the funds is a separate operation by the receiving account. [Claim the received note](#claim-a-private-payout-with-usewallet) · [How private delivery works](./checkout.md#send-a-private-payment-to-a-merchant)

The React example uses its own inbox in the merchant origin's IndexedDB in the payer's browser. Reconnect the same account and select the original invoice to download its copy. To recover a 0.11 order into a new inbox, use the original invoice ID with the upgraded host and request delivery again. The host verifies the funding and asks permission to release the original bytes. In a deployed checkout, `persistOriginal` can wait for an authenticated merchant inbox to commit the original against that order. The receiving service then retains its copy when the payer clears the browser.
