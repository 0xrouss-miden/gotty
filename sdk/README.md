# @gotty/miden

Connect an EVM wallet already selected by your app to a Guardian-backed Miden account on testnet. The browser SDK accepts an EIP-1193 provider or a typed-data signing function. Dynamic has an optional adapter.

## Install in another app

Build the private package from the repository root with `npm run pack:sdk`. Install the resulting archive in your app.

```bash
npm install /path/to/gotty/sdk/gotty-miden-0.2.0.tgz
```

npm installs the common peers for Miden JS 0.17.8 and Guardian 0.20.0. The SDK depends directly on viem 2.47.5 so the host can keep its own wallet client version. A Vite app can use the following configuration. Miden and its WASM load when the user activates the wallet.

```ts
import { defineConfig } from 'vite'

export default defineConfig({
  build: { target: 'esnext' },
  worker: { format: 'es' },
  resolve: { dedupe: ['@miden-sdk/miden-sdk'] },
  optimizeDeps: {
    exclude: ['@gotty/miden', '@miden-sdk/miden-sdk', '@openzeppelin/miden-multisig-client'],
    include: ['@openzeppelin/guardian-client'],
  },
})
```

## Connect an existing wallet

Pass the address selected in the host app. Create a lifetime for that selection and abort it on logout, a wallet switch or component teardown. A Reown or Privy integration can supply its connected Ethereum provider. [Reown provider hook](https://docs.reown.com/appkit/react/core/hooks#useappkitprovider) · [Privy Ethereum provider](https://docs.privy.io/wallets/using-wallets/ethereum/ethereum-provider)

```ts
import { connectMiden, fromEip1193 } from '@gotty/miden'

const lifetime = new AbortController()
const wallet = fromEip1193({ provider, address })
const session = await connectMiden({ wallet, signal: lifetime.signal })

const { balance, notes } = await session.refresh()
showAccount(session.address, balance, notes)

// In the host's wallet-change or sign-out handler
lifetime.abort()
await session.close()
```

The provider path reads `eth_accounts` and requests `eth_signTypedData_v4` for the selected address. It rechecks authorization when the signature returns. A primary-account switch, removal of the selected address or a provider disconnect invalidates the session when the provider emits those events. The app can observe `session.signal` and await `session.close()` to finish releasing its browser store. [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193)

A wallet client that already exposes `signTypedData` can use the same connection. With viem, pass the selected account to the signing method.

```ts
import { connectMiden, fromTypedDataSigner } from '@gotty/miden'

const wallet = fromTypedDataSigner({
  address,
  signTypedData: data => walletClient.signTypedData({ ...data, account: address }),
})
const session = await connectMiden({ wallet, signal: lifetime.signal })
```

Guardian supplies the domain, types and message. The wallet must produce a recoverable ECDSA signature for the selected address. The callback also receives the lifetime signal as a second argument for apps that manage a signing dialog. Apps that already use a Guardian multisig client can call `connectEvmSigner({ wallet, signal })` and pass the returned `signer` to that client. Call the binding's `close()` on teardown. [Guardian EIP-712 signer](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/signers/ledger.ts)

## Recover or choose an account

The default network is `midenTestnet`. To point at a different testnet service, pass `network: { ...midenTestnet, guardianUrl }`. The client checks Guardian’s network, stable 0.20.x release, v2 session support and the native testnet asset.

Guardian looks up accounts by proof of key ownership. A single compatible account opens immediately. When several match, supply a chooser or a previously saved Miden account ID.

```ts
const session = await connectMiden({
  wallet,
  signal: lifetime.signal,
  selectAccount: (ids, signal) => showAccountPicker(ids, signal),
})
// On a later visit, pass accountId: session.id to select this account directly.
```

The chooser returns one of the offered IDs. With no chooser, ambiguous recovery throws `AccountSelectionRequiredError` with its `accountIds`. An unknown saved ID fails the connection. When the initial lookup is empty and the app supplied no ID, the SDK creates the pilot's deterministic account from the signer and Guardian commitments. Recovery scans for public notes. Refresh also fetches notes from Miden Note Transport.

## Send USDCx and claim notes

A USDCx amount is a `bigint` in base units. One USDCx equals `1_000_000n`. Show the returned review, including the fee, before authorizing a payment.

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

On the recipient, call `session.refresh()` to list `notes`, then `session.prepareClaim(note.id)` and use the same review and authorization flow. Guardian receives the note data when the SDK prepares a claim. Call `retryProof()` when the snapshot reports `retryProof`. The current session keeps the submission attempt in memory. [Demo flow and confirmed testnet payments](https://github.com/0xrouss-miden/gotty/blob/main/demo/README.md#testnet-evidence)

## Dynamic adapter

Apps using Dynamic can install `@dynamic-labs-sdk/client@1.53.0` and `@dynamic-labs-sdk/evm@1.53.0` and import the adapter subpath. The app owns login, device registration and embedded wallet provisioning.

```ts
import { connectMiden } from '@gotty/miden'
import { fromDynamicWallet } from '@gotty/miden/dynamic'

const wallet = fromDynamicWallet({
  client: dynamicClient,
  wallet: selectedDynamicWallet,
  onStepUp: (challenge, signal) => showVerificationDialog(challenge, signal),
})
const session = await connectMiden({ wallet, signal: lifetime.signal })
```

Supply `onStepUp` for embedded wallets that require additional verification. The UI can request the email code with `challenge.send?.()`, call `challenge.verify(code)` for email or TOTP, or `challenge.verify('')` for a passkey. Resolve the dialog after verification and dismiss it when the signal aborts. [Demo integration](https://github.com/0xrouss-miden/gotty/blob/main/demo/src/ui/session.tsx)

Apps migrating from the private `@gotty/miden-dynamic@0.1.2` archive should replace it with `@gotty/miden@0.2.0` and use the imports above. The signer commitment and Miden account derivation are compatible with the pilot.
