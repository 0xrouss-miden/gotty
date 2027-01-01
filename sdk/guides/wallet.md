# Connect an EVM wallet

[SDK quickstart](../README.md)

- [Upgrade from dev.3](#upgrade-from-dev3)
- [Upgrade from 0.23.0](#upgrade-from-0230)
- [Connect an existing wallet](#connect-an-existing-wallet)
- [Reconnect in the same browser](#reconnect-in-the-same-browser)
- [Private data in the browser](#private-data-in-the-browser)
- [Use a server-backed signer](#use-a-server-backed-signer)
- [Generate the transaction proof on the user's device](#generate-the-transaction-proof-on-the-users-device)
- [Next.js App Router](#nextjs-app-router)
- [Recover or choose an account](#recover-or-choose-an-account)
- [Use the same account on two devices](#use-the-same-account-on-two-devices)
- [Dynamic adapter](#dynamic-adapter)
- [Configure Vite](#configure-vite)

## Upgrade from dev.3

The public testnet now runs Guardian 0.22. The dev.3 build stops before account lookup on this server. [Replace the archive](../README.md#install-in-another-app) and refresh your lockfile. If you pin dependencies, use `@miden-sdk/miden-sdk@0.19.2`, `@openzeppelin/guardian-client@0.22.0` and `@openzeppelin/miden-multisig-client@0.22.0`. Keep the optional Miden wallet adapters at `0.19.0`. Check `npm ls @miden-sdk/miden-sdk` for conflicting versions.

Gotty accepts stable Guardian 0.20.x, 0.21.x and 0.22.x testnet servers with v2 sessions. Gotty executes transactions in the client, so the [Guardian 0.22 changes to server execution](https://github.com/OpenZeppelin/guardian/releases/tag/v0.22.0) require no changes to your saved operations. Reopen the same account and [check any interrupted payment](./recovery.md#recover-an-operation-after-a-reload) before sending again.

If you pass a Guardian signer directly to `MidenPilotWallet.open`, Gotty uses its optional `signProposal` method for approvals. The wallet receives the reviewed commitment, transaction summary, account ID and Guardian endpoint. EVM wallets connected through `connectMiden` continue to sign the commitment with EIP-712.

## Upgrade from 0.23.0

The testnet validator quorum changed. On 12 December 2026, browser clients 0.17.8, 0.17.10 and 0.18.2 rejected the block headers. Miden 0.19.0 read the same network and synced. [Miden 0.19.0 release notes](https://github.com/0xMiden/web-sdk/releases/tag/v0.19.0)

1. Replace the old archive and [align your Miden and Guardian dependencies](#upgrade-from-dev3).
2. Keep your app's saved account IDs, operation records and original private note files. The SDK still creates an isolated store for each connection. If your own app reuses a Miden 0.17 IndexedDB store, opening it with 0.19 upgrades it one way. Keep a backup before switching. [OpenZeppelin upgrade notes](https://github.com/OpenZeppelin/guardian/releases/tag/v0.21.0)
3. Run `npm run check:testnet` from the Gotty checkout. This test uses Chrome, public Guardian status and Miden chain reads. It stops before a lookup or account creation. For an actual wallet, reopen with the same EVM key, Guardian and saved account ID. Compare the account and a known receipt before starting a new payment.

A successful sync alone does not establish live co-signing, proving or inclusion.

## Connect an existing wallet

Use the address and wallet that the user already selected in your app. In the **Connect to Miden** action, pass that selection to the SDK. Keep one abort signal for its lifetime and abort it on logout, a wallet switch or component teardown. [Wallets and environments tested](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#tested-wallets-and-environments)

| What the app already has | SDK input | Working integration |
| --- | --- | --- |
| Reown AppKit's `useAppKitProvider('eip155')` | `fromEip1193({ address, provider })` | [Reown example](https://github.com/0xrouss-miden/gotty/blob/main/examples/reown/host.tsx) · [Reown provider hook](https://docs.reown.com/appkit/react/core/hooks#useappkitprovider) |
| A selected Privy `ConnectedWallet` | Pass the result of `getEthereumProvider()` to `fromEip1193`, or adapt its viem client with `fromTypedDataSigner` | [Privy example](https://github.com/0xrouss-miden/gotty/blob/main/examples/privy/host.tsx) · [Privy Ethereum provider](https://docs.privy.io/wallets/using-wallets/ethereum/ethereum-provider) |
| A Dynamic client and selected wallet account | `fromDynamicWallet({ client, wallet, onStepUp })` from `@gotty/miden/dynamic` | [Dynamic demo](https://github.com/0xrouss-miden/gotty/blob/main/demo/src/ui/session.tsx) |

```ts
import type { MidenSession } from '@gotty/miden'

// Create one lifetime for each selected EVM wallet.
const lifetime = new AbortController()
let session: MidenSession | undefined

async function onConnectToMiden() {
  const { connectMiden, fromEip1193, formatAmount } = await import('@gotty/miden')
  session = await connectMiden({
    wallet: fromEip1193({ provider, address }),
    signal: lifetime.signal,
  })
  const { balance } = await session.refresh()
  showAccount(session.address, formatAmount(balance)) // testnet USDCx, six decimals
}

async function onWalletDeselected() {
  lifetime.abort()
  await session?.close()
}
```

Opening an existing account normally asks the EVM wallet to sign Guardian’s discovery, lookup and session requests. A balance refresh uses that session. An incoming payment adds to the vault when its recipient claims the note. [Use the same account on two devices](#use-the-same-account-on-two-devices) · [Send USDCx and claim notes](./payments.md#send-usdcx-and-claim-notes)

The provider path reads `eth_accounts` and requests `eth_signTypedData_v4` for the selected address. It rechecks authorization when the signature returns. A primary-account switch, removal of the selected address or a provider disconnect invalidates the session when the provider emits those events. A disconnect reported during a request or loss of permission to read the accounts also ends the binding. Declining an individual signature leaves the wallet connected. The host should also abort its signal when its own selection changes, including when a user selects another wallet with the same address. [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193)

A wallet client that already exposes `signTypedData` can use the same connection. With viem, pass the selected account to the signing method.

```ts
import { connectMiden, fromTypedDataSigner } from '@gotty/miden'

const wallet = fromTypedDataSigner({
  address,
  signTypedData: data => walletClient.signTypedData({ ...data, account: address }),
})
const session = await connectMiden({ wallet, signal: lifetime.signal })
```

You can also pass a class instance to `fromTypedDataSigner`. The SDK binds its `signTypedData`, `assertActive` and `subscribeDisconnect` methods to the instance. Standalone callbacks work too.

Request one signature per callback. If the wallet loses its reply, return the failure to the app and check the original operation before offering another prompt. Forwarding a `WalletRequestError` from a fallback wallet cannot establish that the first wallet declined.

Guardian supplies the domain, types and message. The wallet must produce a recoverable ECDSA signature for the selected address. The callback receives an `AbortSignal` as its second argument. Dismiss your signing UI when it aborts. For a payment this includes cancellation of that specific review. The SDK discards a signature returned after cancellation. Apps that already use a Guardian multisig client can call `connectEvmSigner({ wallet, signal })` and pass the returned `signer` to that client. Call the binding's `close()` on teardown. [Guardian EIP-712 signer](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/signers/ledger.ts)

The callback can return a hex signature typed as a JavaScript `string`, as ethers v6 does. The SDK verifies that it signs the requested payload with the selected key. Ethers derives `EIP712Domain` from its separate `domain` argument. Pass the application types and message to its signer as shown in the tested adapter. [ethers v6 adapter](https://github.com/0xrouss-miden/gotty/blob/main/examples/shared/ethersWallet.ts) · [ethers signer API](https://docs.ethers.org/v6/api/providers/#Signer-signTypedData)

If your signing callback performs asynchronous work, such as device verification, it can accept a third argument, `beforePrompt`. After that work, call `await beforePrompt?.()` and `signal.throwIfAborted()` immediately before invoking the wallet signer. The callback belongs to that signing request and expires when the connector returns or the review is canceled. The Dynamic adapter and the Privy example recheck the payment after their own wallet checks.

Both connection paths throw `WalletRequestError` when the user declines a wallet request (`code: 'wallet_request_rejected'`) or the wallet reports an unsupported method (`code: 'wallet_method_unsupported'`). A refusal leaves an established session usable. Offer a wallet that supports typed-data signing when the required method is unavailable. The error preserves the original exception in `cause` and its code in `providerCode`. [Provider errors](https://eips.ethereum.org/EIPS/eip-1193#provider-errors) · [viem errors](https://viem.sh/docs/glossary/errors)

During authorization, a failed wallet check before signing can surface as [`ReviewPreflightError`](./recovery.md#recover-an-operation-after-a-reload). If the caller aborts, the request rejects with the signal’s reason. If a review or session ends before signing, check `ReviewCanceledError.unsignedProposalId` before releasing a claim.

### Reconnect in the same browser

After your host has authenticated the user and confirmed the selected wallet, you can opt in to faster connections. Keep calling `connectMiden` from the user's action.

```ts
const session = await connectMiden({
  wallet,
  signal: lifetime.signal,
  reconnect: { profile: user.id, session: login.id },
})
```

Use a stable profile ID and a non-secret login ID that changes on each sign-in and survives reloads. Never pass a token. Abort the lifetime on logout or wallet change. Omit `session` to require a fresh Guardian grant on each connection. Omit `reconnect` entirely for the usual discovery flow.

| Connection | Expected EVM signatures |
| --- | --- |
| New account | 4 |
| First recovery on this browser, including an upgrade without a saved hint | 3 |
| Known account after sign-in or grant expiry | 1 |
| Reload in the same tab with the same login and an active grant | 0 |

These counts exclude host sign-in and wallet verification. A claim or payment still needs its own approval. Check interrupted operations before sending again.

The SDK remembers the public EVM key and Miden account ID in local storage for this profile, wallet and network. It also saves the block range already [searched for payments](#recover-or-choose-an-account) and the IDs of the public notes left to claim, so the next connection continues from there. With a login ID it also saves Guardian's non-exportable session key in IndexedDB and a matching marker in session storage. The requested lifetime is one hour. Closing the session or aborting its signal clears the matching marker and requests local key removal. Clearing site data removes the saved account hint as well. If storage is unavailable, expect additional prompts.

Guardian still loads the account, and the SDK verifies its identity and signing policy. A failed check stops that attempt. A temporary provider or service failure keeps the hint for the next attempt. An incompatible identity or signing policy clears it.

An explicit `accountId` takes precedence. When discovery finds multiple IDs, Gotty clears the previous hint. Pass the selected ID again on reload or supply `selectAccount` so the user can choose among compatible accounts. To discover newly linked accounts, connect without `reconnect`.

### Private data in the browser

Each session keeps its account state and private notes in its own IndexedDB database. Closing the session or aborting its signal requests deletion of that database. A reload, a crash or a closed tab skips this step, so the private notes stay on the device until your app next connects to Miden on the same origin. That connection deletes abandoned databases in the background. A session still open in another tab keeps its own.

Await `session.close()` to observe cleanup failures. If another connection briefly blocks deletion, the SDK holds the session lock while that connection closes. After five seconds of blocking, `close()` rejects with `InvalidStateError` and releases the lock. The browser keeps the deletion pending until the connection closes. A later connection retries abandoned stores. If opening a session and cleaning it up both fail, the SDK throws an `AggregateError` with the opening failure in `cause` and both failures in `errors`.

Leaving the page can end the session too, even when the user comes back with the Back button. Firefox loads the page again. Chrome does the same if another tab connected in the meantime. Safari brings the page back and aborts `session.signal`. Offer to reconnect and [check the saved operation](./recovery.md#recover-an-operation-after-a-reload) before sending again.

Gotty uses [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) to tell open sessions from abandoned ones. A browser that cannot grant a lock or list its databases skips the cleanup. Databases named `gotty-` followed directly by a UUID also stay. Earlier builds created them without a lock, so Gotty cannot tell whether a tab still uses one. Clearing the site data removes them along with your app's journal and any private note files saved in the browser. Export those files first.

### Use a server-backed signer

If the app manages an EVM key through a signing service, adapt that service with `fromTypedDataSigner`. Keep the private key in the service. The service must return a recoverable ECDSA signature for the exact typed data and selected address. Tie each request to the signed-in user, show the payment review, honor cancellation and use `beforePrompt` after any asynchronous verification. The browser still runs Miden, stores the journal and owns the session.

Running the whole Miden session in Node is experimental. A browser session opens a dedicated IndexedDB database. When Node resolves this package, it uses a separate temporary SQLite directory per session. A normal close or failed connection disposes the client and removes the directory the session created. An abrupt process exit can leave its directory behind, and later sessions leave it alone. A restart needs a new connection and an application-owned record of each operation. Test full payment, crash recovery and concurrent service workers before relying on that runtime.

### Generate the transaction proof on the user's device

Choose the prover when opening the Miden session. The same choice works with an EIP-1193 provider, a typed-data signer or the Dynamic adapter.

```ts
const session = await connectMiden({
  wallet: fromEip1193({ provider, address }),
  signal: walletSelection.signal,
  proving: 'local',
})
```

In local mode a dedicated browser worker generates the proof. The transaction witness, including the private inputs used in the proof, stays on the device during this step. With the default `'remote'` mode, the configured prover receives the witness. Your host can use the disclosure for each private operation to tell the user which services receive its data.

Before a spending signature, the SDK starts the worker and waits up to 30 seconds for its WebAssembly runtime to load. A startup failure raises `LocalProverUnavailableError`. Keep the local choice and let the user retry after fixing the browser setup. A later proving failure can still require `retryProof` for the same execution.

Serve the bundled worker and Miden’s single-threaded WebAssembly with the app. The page passes the execution to the worker, so the user still trusts the scripts your app serves. A host with a Content Security Policy must allow that worker to load. If the browser lacks Web Worker support, `connectMiden` rejects local mode before requesting a wallet signature. [Miden Web SDK build options](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/README.md#threading-model--when-to-pick-mt)

```ts
const prover = disclosure.prover
const provingMessage = prover.mode === 'local'
  ? 'This browser will generate the proof.'
  : `The prover at ${new URL(prover.url).origin} will receive the transaction witness.`
```

Guardian receives the signed summary and the note data required by that operation. Miden RPC receives sync queries and the completed transaction. Validators can decrypt its submitted inputs. To claim an incoming private note on another device, that device needs the original note data from the sender, the host’s backup, its delivery service or Note Transport. [Private payment delivery](./private-notes.md#deliver-a-private-payment) · [Miden transaction execution](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/js/resources/transactions.js)

Keep the session open while the worker generates the proof. Closing the session stops the worker. If local proving fails, check `(await session.refresh()).retryProof`. When it is true, the app can offer `session.retryProof()` for the same execution and prover. The retry checks the original candidate using the session’s existing Guardian grant. If the grant has ended or the page has reloaded, reconnect and look up the original operation with its saved handle. [Retry an operation](./recovery.md#resend-a-transaction-from-the-same-session) · [Recover an operation](./recovery.md#recover-an-operation-after-a-reload)

### Next.js App Router

Render the wallet action in a Client Component. Load the SDK inside the click handler, using the provider and abort signal from the host's current wallet selection. This keeps the server-rendered page available while the browser loads Miden on demand. [Next.js Client Components](https://nextjs.org/docs/app/api-reference/directives/use-client) · [Loading libraries on demand](https://nextjs.org/docs/app/guides/lazy-loading)

```tsx
'use client'
import type { Eip1193Provider, MidenSession } from '@gotty/miden'
import type { Address } from 'viem'

// Call from an onClick in the component that owns the existing wallet connection.
export async function openMiden(
  address: Address, provider: Eip1193Provider, signal: AbortSignal,
): Promise<MidenSession> {
  const { connectMiden, fromEip1193 } = await import('@gotty/miden')
  return connectMiden({ wallet: fromEip1193({ address, provider }), signal })
}
```

A Next.js 16.4.6 production build with Turbopack prerendered the wallet action. In Chrome, clicking it loaded the Miden WASM and recovered the milestone 1 account with 8.999748 USDCx via its selected EIP-1193 provider. [Recorded account and original payment](https://github.com/0xrouss-miden/gotty/blob/main/demo/README.md#guardian-0200-on-1-december-2026)

## Recover or choose an account

The default network is `midenTestnet`. For a custom Testnet Guardian, use `network: { ...midenTestnet, guardianUrl, guardianCommitment }` with an independently verified key commitment. The client checks Guardian’s environment, signing key, [supported version](#upgrade-from-dev3), v2 session support, RPC genesis and fee asset. See [network selection and Guardian changes](./networks.md) before changing providers or connecting to Mainnet. Opening a different Guardian by URL alone cannot migrate an account.

If the public RPC probe, initial chain sync or block-zero request fails, `RpcUnavailableError` (`rpc_unavailable`) means the selected service could not be reached. Retry the public check. A mismatched genesis or fee issuer requires checking the configuration.

If Guardian’s status check fails, `GuardianUnavailableError` (`guardian_unavailable`) means the request failed or the service reported that it was unhealthy. Offer another attempt. A `GuardianCompatibilityError` (`guardian_incompatible`) identifies the setting that needs attention in `reason`, one of `environment`, `version` or `sessions`. Both errors are available from `@gotty/miden`.

Guardian looks up accounts by proof of key ownership. A single compatible account opens immediately. When several match, supply a chooser or a previously saved Miden account ID.

```ts
const session = await connectMiden({
  wallet,
  signal: lifetime.signal,
  selectAccount: (ids, signal) => showAccountPicker(ids, signal),
})
// On a later visit, pass accountId: session.id to select this account directly.
```

The chooser returns one of the offered IDs. With no chooser, ambiguous recovery throws `AccountSelectionRequiredError` with its `accountIds`. An unknown saved ID fails the connection. When the initial lookup is empty and the app supplied no ID, the SDK creates the pilot's deterministic account from the signer and Guardian commitments. Recovery loads the public notes this account can still claim and leaves spent ones out. Refresh also fetches notes from Miden Note Transport.

Miden lists public notes by a short tag that several accounts can share, so an account may have to read many notes sent to others. The connection waits up to two seconds for this search and finishes a longer one in the background. Later refreshes add what it finds, up to ten payments at a time, and continue a search that failed. Snapshots report `recoveryIncomplete: true` until every earlier payment is added. With [`reconnect`](#reconnect-in-the-same-browser), the next login continues an interrupted search from the last blocks it saved.

If the node lists a note but omits its contents, Gotty continues searching older blocks and retries the affected range on later reads. Use [`recoveryError`](./account.md#watch-an-account) to distinguish this from a search that is simply taking longer.

## Use the same account on two devices

Open Miden on each device with the same EVM signing key and Guardian. Each connection registers a separate, in-memory delegation. Guardian grants it access to accounts that the EVM key cosigns on that Guardian, including accounts it may cosign later. Reads use the delegated key. Spending still requires the EVM wallet to sign the reviewed Miden transaction. Opening a second connection keeps the account's signer set, threshold and nonce intact. Calling `session.close()` discards this browser's session and requests revocation of its grant. The other device can keep using its own grant. [Guardian session scope](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/guardian-client/src/types.ts) · [Guardian session lifecycle](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/session/manager.ts)

The SDK requests a one-hour grant, subject to the operator's limit. If a request encounters an expired, revoked or rejected grant, the Miden session ends. Its signal carries a `GuardianSessionEndedError` with code `guardian_session_ended` and reason `expired`, `revoked` or `rejected`. Guardian checks expiry shortly before the deadline. The host's EVM login remains available. The [browser can also end a session](#private-data-in-the-browser) with another `PilotError`. Offer an explicit reconnect action using the same selected wallet and Miden account.

```ts
import { connectMiden, PilotError } from '@gotty/miden'

const onEnded = () => {
  const reason = session.signal.reason
  if (reason instanceof PilotError && !lifetime.signal.aborted) {
    showReconnectButton(() => connectMiden({ wallet, signal: lifetime.signal, accountId: session.id }))
  }
}
if (session.signal.aborted) onEnded()
else session.signal.addEventListener('abort', onEnded, { once: true })
```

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

If the user explicitly cancels verification for a spending signature, reject `onStepUp` with `new WalletRequestError('wallet_request_rejected', 'MFA_CANCEL', undefined)` from `@gotty/miden`. A signal abort, wallet switch or lost reply does not establish a refusal. [Check the original operation](./recovery.md#recover-an-operation-after-a-reload) before requesting another signature.

Gotty uses Dynamic’s preferred supported method, falling back to the first supported credential. The signature waits for a successful `verify` and the end of the dialog. Canceling the request or closing the dialog expires the challenge callbacks. The optional `onSignature` callback observes completed signatures. The SDK reports errors from that callback separately and keeps the signature.

For external accounts, the adapter subscribes to Dynamic's account, provider and disconnection events. It checks the selected address before and after each signature. Losing access to the account, removing the provider or replacing it under the same key closes every session using that adapter. When the user reconnects, build a fresh adapter from the current wallet. If a wallet omits disconnection events, abort the host signal as soon as the app observes a selection change or logout.

For WalletConnect, grant the selected account and `eth_signTypedData_v4` on Dynamic's active network. The adapter checks both before signing, including after the final spending checkpoint. If the pairing changes, reconnect the same account and check any pending request before reviewing again.

For external wallets, the host completes any MFA required at Dynamic sign-in before calling the adapter. Embedded-wallet signing challenges use `onStepUp`. The pilot's live sandbox runs used sign-in MFA disabled. [Verified Dynamic configurations](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/demo/README.md#testnet-evidence)

When migrating from the private `@gotty/miden-dynamic@0.1.2` archive, install this release of `@gotty/miden` and use the imports above. The existing signer commitment and Miden account derivation carry over from the pilot. [Install the SDK](../README.md#install-in-another-app)

## Configure Vite

npm installs the common peers for Miden JS 0.19.2 and the OpenZeppelin 0.22.0 clients. The SDK depends directly on viem 2.47.5 so the host can keep its own wallet client version. A Vite app can use the following configuration. Miden and its WASM load when the user activates the wallet.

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
