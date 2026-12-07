# @gotty/miden

Connect an EVM wallet already selected by your app to a Guardian-backed Miden account on testnet. The browser SDK accepts an EIP-1193 provider or a typed-data signing function. Dynamic has an optional adapter.

## Install in another app

From your app directory, use GitHub CLI with read access to `0xrouss-miden/gotty` to download the testnet release. Keep the archive at the same path for `npm ci`. The repository includes the SHA-256 checksum and a command to verify it. [Verify the release archive](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/README.md#install-the-testnet-sdk)

```bash
mkdir -p vendor &&
  gh release download sdk-v0.23.0 --repo 0xrouss-miden/gotty \
    --pattern gotty-miden-0.23.0.tgz --dir vendor &&
  npm install ./vendor/gotty-miden-0.23.0.tgz
```

To build from source, run `npm run pack:sdk` in the repository root and install the archive from `sdk/`.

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

Use the address and wallet that the user already selected in your app. In the **Connect to Miden** action, pass that selection to the SDK. Keep one abort signal for its lifetime and abort it on logout, a wallet switch or component teardown. [Wallets and environments tested](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#tested-wallets-and-environments)

| What the app already has | SDK input | Working integration |
| --- | --- | --- |
| Reown AppKit's `useAppKitProvider('eip155')` | `fromEip1193({ address, provider })` | [Reown example](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/reown/host.tsx) · [Reown provider hook](https://docs.reown.com/appkit/react/core/hooks#useappkitprovider) |
| A selected Privy `ConnectedWallet` | Pass the result of `getEthereumProvider()` to `fromEip1193`, or adapt its viem client with `fromTypedDataSigner` | [Privy example](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/privy/host.tsx) · [Privy Ethereum provider](https://docs.privy.io/wallets/using-wallets/ethereum/ethereum-provider) |
| A Dynamic client and selected wallet account | `fromDynamicWallet({ client, wallet, onStepUp })` from `@gotty/miden/dynamic` | [Dynamic demo](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/demo/src/ui/session.tsx) |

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

Opening an existing account normally asks the EVM wallet to sign Guardian’s discovery, lookup and session requests. A balance refresh uses that session. An incoming payment adds to the vault when its recipient claims the note. [Use the same account on two devices](#use-the-same-account-on-two-devices) · [Send USDCx and claim notes](#send-usdcx-and-claim-notes)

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

Guardian supplies the domain, types and message. The wallet must produce a recoverable ECDSA signature for the selected address. The callback receives an `AbortSignal` as its second argument. Dismiss your signing UI when it aborts. For a payment this includes cancellation of that specific review. The SDK discards a signature returned after cancellation. Apps that already use a Guardian multisig client can call `connectEvmSigner({ wallet, signal })` and pass the returned `signer` to that client. Call the binding's `close()` on teardown. [Guardian EIP-712 signer](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/signers/ledger.ts)

The callback can return a hex signature typed as a JavaScript `string`, as ethers v6 does. The SDK verifies that it signs the requested payload with the selected key. Ethers derives `EIP712Domain` from its separate `domain` argument. Pass the application types and message to its signer as shown in the tested adapter. [ethers v6 adapter](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/shared/ethersWallet.ts) · [ethers signer API](https://docs.ethers.org/v6/api/providers/#Signer-signTypedData)

If your signing callback performs asynchronous work, such as device verification, it can accept a third argument, `beforePrompt`. After that work, call `await beforePrompt?.()` and `signal.throwIfAborted()` immediately before invoking the wallet signer. The callback belongs to that signing request and expires when the connector returns or the review is canceled. The Dynamic adapter and the Privy example recheck the payment after their own wallet checks.

Both connection paths throw `WalletRequestError` when the user declines a wallet request (`code: 'wallet_request_rejected'`) or the wallet reports an unsupported method (`code: 'wallet_method_unsupported'`). A refusal leaves an established session usable. Offer a wallet that supports typed-data signing when the required method is unavailable. The error preserves the original exception in `cause` and its code in `providerCode`. A host or review cancellation rejects with the abort signal's reason. [Provider errors](https://eips.ethereum.org/EIPS/eip-1193#provider-errors) · [viem errors](https://viem.sh/docs/glossary/errors)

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

Serve the bundled worker and Miden’s single-threaded WebAssembly with the app. The page passes the execution to the worker, so the user still trusts the scripts your app serves. A host with a Content Security Policy must allow that worker to load. If the browser lacks Web Worker support, `connectMiden` rejects local mode before requesting a wallet signature. [Miden Web SDK build options](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/README.md#threading-model--when-to-pick-mt)

```ts
const prover = disclosure.prover
const provingMessage = prover.mode === 'local'
  ? 'This browser will generate the proof.'
  : `The prover at ${new URL(prover.url).origin} will receive the transaction witness.`
```

Guardian receives the signed summary and the note data required by that operation. Miden RPC receives sync queries and the completed transaction. Validators can decrypt its submitted inputs. To claim an incoming private note on another device, that device needs the original note data from the sender, the host’s backup or its delivery service. [Private payment delivery](#deliver-a-private-payment) · [Miden transaction execution](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/js/resources/transactions.js)

Keep the session open while the worker generates the proof. Closing the session stops the worker. If local proving fails, check `(await session.refresh()).retryProof`. When it is true, the app can offer `session.retryProof()` for the same execution and prover. The retry checks the original candidate using the session’s existing Guardian grant. If the grant has ended or the page has reloaded, reconnect and look up the original operation with its saved handle. [Retry an operation](#resend-a-transaction-from-the-same-session) · [Recover an operation](#recover-an-operation-after-a-reload)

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

A Next.js 16.4.6 production build with Turbopack prerendered the wallet action. In Chrome, clicking it loaded the Miden WASM and recovered the milestone 1 account with 8.999748 USDCx via its selected EIP-1193 provider. [Recorded account and original payment](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/demo/README.md#guardian-0200-on-1-december-2026)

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

## Use the same account on two devices

Open Miden on each device with the same EVM signing key and Guardian. Each connection registers a separate, in-memory delegation. Guardian grants it access to accounts that the EVM key cosigns on that Guardian, including accounts it may cosign later. Reads use the delegated key. Spending still requires the EVM wallet to sign the reviewed Miden transaction. Opening a second connection keeps the account's signer set, threshold and nonce intact. Calling `session.close()` discards this browser's session and requests revocation of its grant. The other device can keep using its own grant. [Guardian session scope](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/guardian-client/src/types.ts) · [Guardian session lifecycle](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/session/manager.ts)

The SDK requests a one-hour grant, subject to the operator's limit. If a request encounters an expired, revoked or rejected grant, the Miden session ends. Its signal carries a `GuardianSessionEndedError` with code `guardian_session_ended` and reason `expired`, `revoked` or `rejected`. Guardian checks expiry shortly before the deadline. The host's EVM login remains available. Offer an explicit reconnect action using the same selected wallet and Miden account.

```ts
import { connectMiden, GuardianSessionEndedError } from '@gotty/miden'

const onEnded = () => {
  const reason = session.signal.reason
  if (reason instanceof GuardianSessionEndedError && !lifetime.signal.aborted) {
    showReconnectButton(() => connectMiden({ wallet, signal: lifetime.signal, accountId: session.id }))
  }
}
if (session.signal.aborted) onEnded()
else session.signal.addEventListener('abort', onEnded, { once: true })
```

## Read the account's fungible balances

Inside your wallet host, call `session.getFungibleBalances({ signal })` to read the selected account's fungible vault. Each entry has a testnet Bech32 `faucetId` and an integer `amount` in base units as a decimal string. Use `BigInt(amount)` for arithmetic and the faucet ID to identify a currency. A payment received as a note enters the vault when the account claims it. [Account and note state](#watch-an-account)

```ts
import { formatAmount } from '@gotty/miden'
import { toTestnetAccountId } from '@gotty/miden/dapp'

const balances = await session.getFungibleBalances({ signal: panelLifetime.signal })
for (const { faucetId, amount } of balances) {
  const issuer = toTestnetAccountId(faucetId)
  const units = BigInt(amount)
  const display = issuer === session.tokenId ? formatAmount(units) + ' USDCx' : units + (units === 1n ? ' base unit' : ' base units')
  showBalance(issuer, display)
}
```

The official adapter uses a Bech32 address with the BasicWallet routing suffix for each faucet. The wallet session's `tokenId` is hex. Normalize IDs when matching your token registry and use each known token's own decimals.

The read checks the selected account with Guardian and the testnet RPC. When another device has advanced the account, it verifies the newer state in memory. If the wallet and the services disagree, the promise rejects. A successful empty array means the account holds no fungibles. For a separate app, the wallet host can ask the user before sharing these balances. [Share balances with a Miden dapp](#share-fungible-balances-with-usewallet)

## Watch an account

`session.watchAccount()` keeps the account view current while the user is idle. The first active subscription schedules a read immediately. Subsequent listeners join the next completed sample. Each sample syncs the chain and Note Transport. An incoming payment can appear in `notes` while the recipient's account nonce and vault balance stay the same. Claiming the note changes the vault.

```ts
const stop = session.watchAccount({
  onSnapshot(snapshot) {
    showVault(snapshot.account.assets)
    showClaimableNotes(snapshot.notes)
    showLastSyncedBlock(snapshot.syncHeight)
  },
  onError(error) {
    markAccountViewStale(error)
  },
  signal: panelLifetime.signal,
})

// When the panel closes, call stop() or abort panelLifetime.
stop()
```

Listeners on one session share a single sync. The default `intervalMs` is 10,000. The shortest active interval determines the delay between reads, and each listener receives every completed sample. Calling `session.refresh()` also publishes its sample and resets that delay. A foreground transaction takes priority after the account read already in progress. Polling resumes when the transaction releases the account.

The watcher uses the existing Guardian grant. A transient read failure reaches `onError` and the next interval retries. Grant loss reports `GuardianSessionEndedError` once and ends the watch. Reconnect from a user action. Unsubscribing, aborting the watch signal, closing the session or changing the host wallet stops delivery, including outstanding samples. Keep any last snapshot scoped to the selected wallet and Miden account.

`refresh()` and `onSnapshot` return the same `AccountSnapshot` shape.

| Field | Meaning |
| --- | --- |
| `account.id`, `account.address` | Account ID in hex and testnet address in Bech32. |
| `account.nonce`, `account.commitment` | Nonce as a `bigint` and commitment of the synchronized local Miden account. |
| `guardian.nonce`, `guardian.commitment` | Nonce as a `number` and commitment of Guardian's canonical state at the time of the read. |
| `syncHeight` | Miden block height used by this chain and note sync. |
| `account.assets` | Each fungible entry includes its `issuerId` and a `bigint` `amount` in that issuer's base units. Each non-fungible entry includes its `issuerId`, complete `vaultKey` and complete four-element `value` word, both encoded as hex. Use both words to identify an NFT. The vault supplies no ordering, symbols or decimal metadata. |
| `balance`, `notes` | Configured native fee-asset balance and claimable native payment notes. With `midenTestnet`, amounts use USDCx base units. |
| `fungibleNotes` | Present when the app supplies `noteFaucets` on connection. Each single-fungible payment includes the issuing `faucetId` and its `amount` in base units. |
| `pending`, `history`, `receipt` | Account availability, recent Guardian history and the current session's latest confirmed transaction receipt, when present. |
| `retryProof`, `retrySubmission` | Whether the open session can retry proving, or can resend a previously proven transaction once. When present, `retrySubmission` identifies the transaction and the block at which its proof expires. |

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

On the recipient, call `session.refresh()` to list `notes`. Use `prepareClaim(note.id)` for a public note and `prepareClaim(note.id, { confirmDisclosure })` for a private one. Collect consent for the services described in the callback. Both claims use the same review and authorization flow. [Demo flow and confirmed testnet payments](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/demo/README.md#testnet-evidence)

In 0.6, preparing a new send, claim or swap creates a local review. `authorize(review.id)` saves the operation handle, asks the selected EVM wallet to sign and publishes that same proposal and approval to Guardian. Closing a review, declining the signature, or failing to save the handle leaves a new proposal's slot free. Another device can recover proposals previously published to Guardian. A handle for an unpublished review can return `unknown` there. [Guardian proposal admission](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/push_delta_proposal.rs#L383-L422)

If `authorize` throws `ApprovalPublicationError` with code `approval_publication_unknown`, the wallet already signed and Guardian's response is uncertain. Keep the matching review open so the user can choose **Resume signed approval**. Call `session.resumeSignedApproval(error.proposalId)` on that session. It requires the retained signed draft, checks Guardian for the exact approval and can publish the original signature again. If recovery would require another wallet prompt, it stops. For a private send, make the file-saving callback idempotent for that proposal and note ID. After a reload, use the saved handle to check status. [Operation recovery](#recover-an-operation-after-a-reload)

A new account can claim its first testnet USDCx note and pay the fee from that note. Version 0.4.1 checks that the deployment uses the registered account's code and all its initial storage, including its signer policy. The review shows the incoming amount and fee before asking the wallet to authorize.

The app can call `cancelReview(review.id)` or abort the signal passed to `authorize(review.id, signal)` while a wallet prompt is open. If the signature already reached Guardian or submission started, check the original operation with `refresh()` before preparing another payment.

When another operation occupies the account, `AccountConflictError` carries the code `account_busy`. Refresh the account and wait for its pending operation to settle. If another device has advanced the account since review, the code is `account_state_changed`. Refresh and ask the user to review the updated operation.

### Send a public payment the sender can recover

Use `prepareRecallableSend` when the recipient may need time to collect USDCx and the sender wants a way to recover an unclaimed payment. The recipient can claim the public note as soon as funding is included. From the absolute Miden block `reclaimAtBlock`, both accounts can consume it. The first consumption included on chain wins. Reaching that block alone leaves both balances unchanged. [Miden P2IDE script](https://github.com/0xMiden/protocol/blob/673ed0c7d080d82dfdaed3d36d69ce33c894fbbb/crates/miden-standards/asm/standards/notes/p2ide.masm#L57-L124)

The session checks the USDCx issuer against the fee asset reported by Miden. Its transfer policy applies when funding the note and when either account claims it. [Testnet issuer](https://status.testnet.miden.io/) · [Miden asset callbacks](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/asm/kernels/transaction-core/src/callbacks.masm)

The example uses an app-owned journal scoped to the selected EVM wallet and Miden account. Its `updateOperation` merges the SDK's checkpoints into the existing record for that proposal. Await the IndexedDB transaction so a reload can recover the handle written before signing or its transaction ID written before broadcast. [Connector example journal](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/shared/recallablePaymentRecord.ts)

```ts
import { connectMiden, type MidenSession, type RecallableSendReview, type RecallReview } from '@gotty/miden'

const session = await connectMiden({
  wallet, signal: walletSelection.signal,
  onOperationUpdate: (handle, signal) => journal.updateOperation(handle, signal),
})

async function approvePayment(
  session: MidenSession, review: RecallableSendReview | RecallReview, save: () => Promise<void>,
) {
  let saved = false
  try {
    if (!(await confirmWithUser(review))) return false
    await save()
    saved = true
  } finally {
    if (!saved) session.cancelReview(review.id)
  }
  await session.authorize(review.id)
  return true
}

const funding = await session.prepareRecallableSend({
  to: recipientMidenAddress,
  amount: 1_000_000n,                 // 1 testnet USDCx
  reclaimAtBlock: selectedBlock,      // absolute future block chosen by the sender
  signal: walletSelection.signal,
})
await approvePayment(session, funding, () =>
  journal.saveFunding({ operation: funding.operation, noteId: funding.noteId }))
```

Pass a plain options object with `to`, `amount`, `reclaimAtBlock` and an optional `signal`. The SDK rejects extra terms, including private visibility or another asset issuer. For an ordinary `prepareSend`, omit the recovery block field entirely.

Show the destination, amount, fee, public visibility and recovery block before signing. The transaction approval also has its own `expiresAt`. A funding approval already delivered to Guardian can still be included at or after the recovery block. Either party can then consume the note. The recipient selects it in their refreshed account and uses the usual `prepareClaim(noteId)` and `authorize` flow. [Try the connector example](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#try-a-recallable-usdcx-payment)

On another device, reconnect the original sender account and load the saved funding operation and note ID. `prepareRecall` checks the funding transaction and the note against Guardian and Miden. A successful review includes the original recipient, amount, recovery block, funding transaction and the fee for the new operation.

```ts
const recall = await senderSession.prepareRecall({
  operation: saved.operation, noteId: saved.noteId, signal: walletSelection.signal,
})
if (await approvePayment(senderSession, recall, () => journal.saveRecoveryAttempt(saved, recall.operation))) {
  const handle = await journal.getOperation(recall.operation)
  showOperationStatus(await senderSession.getOperationStatus(handle))
}
```

Each recovery attempt has its own proposal ID. Keep its handle alongside the original funding record and use the same `onOperationUpdate` writer on the reconnected session. A dismissed dialog or a failed first save releases the unsigned review. If signature delivery is inconclusive, use the saved handle and the session's `resumeSignedApproval` flow while that review is open. On another device, import the original handle and check its status. Authorizing a fresh funding review creates a separate payment. Apps that require one payment per invoice across devices can reserve the invoice in their shared order store. [Reconcile a signed approval](#recover-an-operation-after-a-reload)

`RecallUnavailableError.reason` is `too-early` when the observed tip is below `reclaimAtBlock`, `spent` when the note has been consumed, or `unverified` when the SDK cannot establish its funding. For `too-early`, show both heights from the error. For `spent`, an **included transaction for the user's own reviewed claim or recovery** identifies who received the credit. The lookup of an imported handle describes that operation alone. A receipt with only `proposalId` establishes Guardian canonicity. A matching `txId` and `block` establish transaction inclusion. To bind an imported funding operation to a particular note, use the funding evidence verified by `prepareRecall`. [Operation receipts](#recover-an-operation-after-a-reload)

## Accept a payment request from a Miden dapp

The optional `@gotty/miden/dapp` entry lets an EVM app present a Miden checkout from another origin. The wallet stays in the top-level app. The user first chooses to share the selected Miden address and testnet network with the checkout's origin. They review the actual payment in the wallet host before the EVM spend prompt.

Create one host-side journal per connected wallet session. Pass the same instance to the frame and the wallet checkpoint callback. Its IndexedDB rows are shared across tabs. Track the checkout proposals the user approves and save their updates even if the user later closes the frame. Pass the session returned by this version of `connectMiden`. If your app wraps `authorize` or `resumeSignedApproval`, forward every argument, including the host's checkpoint verifier. The host can keep using its existing checkpoint storage for its own operations.

```ts
import { connectMiden, fromEip1193 } from '@gotty/miden'
import { attachPaymentFrame, createPaymentJournal } from '@gotty/miden/dapp'

const journal = createPaymentJournal()
const checkoutProposals = new Map<string, number>() // one map per connected wallet session
const session = await connectMiden({
  wallet: fromEip1193({ provider, address }),
  signal: walletLifetime.signal,
  async onOperationUpdate(handle, signal) {
    if (checkoutProposals.get(handle.proposalId) === handle.nonce) {
      await journal.onOperationUpdate(handle, signal)
    }
    // Also await any checkpoint storage your app uses for this operation.
  },
})

// In the host's share-address button handler, after the configured iframe has loaded.
const stopSharing = attachPaymentFrame({
  frame: checkoutIframe,
  expectedOrigin: 'https://checkout.example',
  session, journal, signal: walletLifetime.signal,
  reviewRequest: (request, signal) => ui.allowPaymentReview(request, signal),
  async confirmPayment({ origin, requestId, review }, signal) {
    const approved = await ui.confirmPayment({ origin, requestId, sender: session.address, ...review }, signal)
    if (approved && !signal.aborted) checkoutProposals.set(review.id, review.operation.nonce)
    return approved
  },
  confirmApprovalRetry: (payment, signal) => ui.resumeSignedCheckout(payment, signal),
})
// Call stopSharing() when the user disconnects the checkout.
```

For each new order, `reviewRequest` displays the requesting origin, selected account, recipient, amount and asset issuer. Wait for the user's permission to check whether the account can fund that order. The SDK then prepares a fresh proposal and `confirmPayment` shows the exact payment, fee and fee issuer for approval. A user who closes the checkout before deciding can reconnect and review the same order again. The browser supplies the origin and source window. A navigation, wallet switch, or disconnection ends the active grant. A merchant gets its own request status and, when independently verified, the transaction ID and block. The account snapshot, journal, EVM address, and EVM provider stay in the host.

In the embedded dapp, use the official Miden 0.17.8 send transaction. The amount is a positive, safe JavaScript integer in the asset's base units. This entry supports public fungible P2ID payments on testnet. Private transfers, recalls and custom transactions have different review and delivery requirements. [Miden send transaction](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts#L6-L35)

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

A status check that times out rejects with `PaymentHostError` and code `unavailable`. Check the same order again when the host is reachable. If the host replies `unknown` and the user wants to reopen an interrupted checkout, reuse the saved request ID and its original payment terms.

The optional `confirmApprovalRetry` callback runs in the wallet host when Guardian cannot confirm publication of the signed approval. Show the original order, recipient, amount and fee. An explicit **Resume signed approval** in that same frame grant lets the SDK reconcile and continue once with the signature held in memory. Choosing **Check status only**, closing the frame or reloading leaves the saved order available for lookup. A merchant status query or repeat request cannot trigger this recovery.

The host's IndexedDB journal records an explicit refusal or reserves the approved purchase immediately before the spend signature. It binds the request ID to the merchant origin, selected Miden account, network and a fingerprint of the canonical payment terms. Replaying a known request queries its original operation. Reusing the ID with different terms fails. A wallet or transport error after authorization starts can leave the result unknown. Tabs of the same host share these reservations. An independent device or cleared browser storage has its own journal. For orders that must survive a device change, reconcile the original order in the merchant's backend before offering another payment. [Two-origin example](https://github.com/0xrouss-miden/gotty/tree/sdk-v0.19.0/examples)

The host rereads the reservation before a spend signature, relay of the signed approval and submission of the proven transaction. Submission requires the saved transaction ID and expiry. If a running session loses the row or finds a different operation, checkout stops and the merchant can check its order history. A signature or delivery from an earlier step may still exist. After the browser clears all site data and the wallet reconnects, reconciliation requires a record retained elsewhere.

For a checkout submission or resend, the wallet checks the reservation on both sides of a fresh RPC height lookup. The browser and the network update independently. Miden enforces the proof expiry when it receives the transaction.

## Let a dapp request a private swap fill

A marketplace can ask the holder of a connected EVM wallet to accept a funded Miden SWAP offer. The maker has already set the price and the private P2ID return. The marketplace shares the offer file and its original note ID with the wallet host. The maker keeps the separate return file. [Create and share an offer](#create-a-private-swap-offer)

In the wallet's share dialog, let the user choose whether this origin may request private swaps. If they agree, supply the additional permission to `attachPaymentFrame` alongside the public checkout callbacks. Use the same host journal and the same session-scoped proposal map as in the public example.

```ts
const privateSwapFill = {
  confirmDisclosure: ({ origin, requestId, disclosure }, signal) =>
    ui.confirmPrivateDisclosure({ origin, requestId, disclosure }, signal),
  async confirmSwapFill({ origin, requestId, review }, signal) {
    const approved = await ui.confirmSwap({ origin, requestId, review }, signal)
    if (approved && !signal.aborted) checkoutProposals.set(review.id, review.operation.nonce)
    return approved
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

Use the same order ID and original offer file across retries. The host stores a fingerprint and the operation handle. Under a public-only grant, a 0.9 host returns `unknown` for a private order. An `included` receipt belongs to the selected taker's transaction. Seeing that somebody consumed the offer is insufficient to identify that taker. The maker separately verifies and claims the return, even from a new device. [Recover the maker's return](#recover-the-return-on-another-device)

## Claim a private payout supplied by an app

A marketplace, game or exchange can deliver a private Miden P2ID note to its customer, then let the customer claim it with their connected EVM wallet. The app supplies the original Miden `NoteFile` or serialized private `Note`, its canonical note ID, the fungible token’s faucet ID and its amount in base units. A wallet host from 0.14 accepts both encodings. Hosts from 0.10 through 0.13 accept `NoteFile`. This also works for a payout sent to an existing account while the user was on another device. The recipient needs access to the file. [How Darwin settles with Bread](https://docs.darwin.market/miden/wallets) · [Miden P2ID contract](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/asm/standards/notes/p2id.masm)

In the wallet host, let the user grant the merchant origin permission to request private payouts. Use the same journal and approved-proposal map as for public checkouts. Show the receiving account, gross credit, token issuer and native fee. For a USDCx payout, also show the amount remaining after the fee.

```ts
const privateP2idClaim = {
  confirmDisclosure: (request, signal) => ui.showPayoutDisclosure(request, signal),
  async confirmClaim({ origin, requestId, review }, signal) {
    const approved = await ui.confirmPayout({ origin, requestId, review }, signal)
    if (approved && !signal.aborted) checkoutProposals.set(review.id, review.operation.nonce)
    return approved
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

## Send one private note with several fungible assets

With Gotty 0.18 or later, a wallet host can fund one private P2ID note for one Miden testnet recipient. Pass one to sixteen distinct fungible issuers and a positive `bigint` amount in each issuer’s base units. Hex and testnet Bech32 addresses can identify the same issuer. The host can use this API with the selected Reown, Privy or Dynamic wallet. The official Miden React adapter at 0.17.8 represents a send with one issuer and one amount. [Miden send transaction](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts#L6-L35)

Connect the session with a durable `onOperationUpdate` handler. Save newer handles by sender and proposal, retaining the transaction ID and expiry across retries and concurrent tabs. In the example below, `transfers` is the wallet host’s private store. Its promises resolve when storage has committed. The SDK calls `saveNoteFile` during authorization, before requesting a spend signature. A storage error stops the operation at that checkpoint. [Operation updates](#recover-an-operation-after-a-reload) · [Example sender store](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/shared/fungibleSendBackup.ts)

```ts
import { connectMiden, type PrivateFungibleSendReview } from '@gotty/miden'

const session = await connectMiden({
  wallet, signal: lifetime.signal,
  onOperationUpdate: (operation, signal) => transfers.updateHandle(operation, signal),
})
const review: PrivateFungibleSendReview = await session.preparePrivateFungibleSend({
  to: order.recipient,
  assets: order.lines.map(line => ({ faucetId: line.issuer, amount: BigInt(line.baseUnits) })),
  confirmDisclosure: (details, signal) => ui.confirmPrivateSendDisclosure(details, signal),
  saveNoteFile: (file, signal) => transfers.saveOriginal(review.operation, file, signal),
  signal: screen.signal,
})
let confirmed = false
try {
  confirmed = await ui.approveSend(review, screen.signal)
} finally {
  if (!confirmed) session.cancelReview(review.id)
}
if (confirmed) await session.authorize(review.id, screen.signal)
```

Show the recipient, the note ID, every issuer and gross amount, and the quoted fee in `feeFaucetId`. For example, sending 1,000 USDCx base units and 1 unit from another faucet with a 126-unit USDCx fee debits the sender by 1,126 USDCx base units and 1 unit respectively. The recipient’s note contains the original 1,000 and 1. Guardian receives the full private note and signed summary when the approval is published. The RPC receives sync queries and the proven transaction, and validators can decrypt the submitted inputs. Remote proving also sends the witness to the prover.

The private sender backup holds the operation handle and original `{ proposalId, noteId, senderId, recipientId, assets, bytes }`. For a portable JSON backup encode each amount as a decimal string and the bytes as Base64, then restore them as `bigint` and `Uint8Array`. Keep that backup under the sender’s control. A fresh device needs the same signing account and Guardian plus this private backup.

When the sender chooses to check the backup, reuse the matching open Miden session. On a new device, connect the selected EVM wallet with the host's original network and Guardian configuration and the backup's `operation.accountId`. This selects the sending account even when the wallet controls several. If a different account is open, let the user select the sender. [Account selection](#recover-or-choose-an-account)

Check the original operation and its private funding receipt first. When the handle includes `txId`, retain that ID and `txExpiresAt` and check the same transaction again if inclusion is pending. A confirmed proposal can still be waiting for verified funding. Only an approval-only handle can reopen a published, unexecuted approval. The SDK verifies that approval against the original note. Continuing the restored review can prove and submit the original funding transaction with the recorded EVM signature.

```ts
import { connectMiden } from '@gotty/miden'

const { operation, file } = await transfers.readSelectedBackup()
const recovered = activeSession ?? await connectMiden({
  wallet, network: configuredNetwork, accountId: operation.accountId, signal: lifetime.signal,
  onOperationUpdate: (handle, signal) => transfers.updateHandle(handle, signal),
})
if (recovered.id !== operation.accountId) throw new Error('Select the sending Miden account.')

const status = await recovered.getOperationStatus(operation)
const receipt = await recovered.getPrivateSendReceipt({ operation, file, signal: screen.signal })
if (receipt) {
  ui.showFundingReceipt(receipt)
} else {
  ui.showFundingStatus(status, operation.txId)
  const canCheckApproval = !operation.txId && (status.status === 'pending' || status.status === 'unknown')
  if (canCheckApproval && await ui.chooseRecoverPublishedApproval(operation)) {
    const restored = await recovered.restoreSignedPrivateFungibleSend({
      operation, file, signal: screen.signal,
      confirmDisclosure: (details, signal) => ui.confirmRecoveryLookup(details, signal),
    })
    if (await ui.confirmResume(restored, screen.signal)) {
      await transfers.saveOriginal(restored.operation, file, screen.signal)
      await recovered.authorize(restored.id, screen.signal)
    } else {
      recovered.cancelReview(restored.id)
    }
  }
}
```

If the original open session raises `ApprovalPublicationError` after signing, its explicit resume action can call `resumeSignedApproval(review.id, signal)` to publish that same signature. A fresh session can recover a signature that reached Guardian. The sender backup contains the note and operation handle, and the original session holds any signature that still needs publication. [Interrupted approvals](#recover-an-operation-after-a-reload)

For delivery, check the funding receipt against the **same original file**. A confirmed proposal alone can lack a verified transaction or block. Hold the recipient download until `getPrivateSendReceipt` returns the funding transaction, block and matching note ID. Ask the user to confirm the intended recipient and explicitly deliver the original bytes through the recipient’s chosen private channel.

```ts
import { toTestnetAccountId } from '@gotty/miden/dapp'

const { operation, file } = await transfers.readSelectedBackup()
const status = await session.getOperationStatus(operation)
if (status.status === 'confirmed') {
  const receipt = await session.getPrivateSendReceipt({ operation, file, signal: screen.signal })
  if (receipt?.noteId === file.noteId &&
      toTestnetAccountId(confirmedRecipient) === file.recipientId) {
    ui.offerNoteDownload(file.bytes, receipt)
  }
}
```

Give the recipient the canonical note ID and its expected issuers and gross amounts along with the note file. They can verify and claim the entire note in one review. [Claim the note](#claim-one-private-note-with-several-fungible-assets) · [Run both wallets](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#send-and-deliver-one-private-note-with-several-currencies)

## Send one private non-fungible asset

In Gotty 0.20.0, a wallet host can send one owned piece to a Miden testnet account. Read the selected sender's refreshed `account.assets`, let the user choose a non-fungible entry, and retain its issuer, full vault key and full value. A name or display label can identify several pieces across collections. The sender needs testnet USDCx for the fee. This API supports standard P2ID transfers from issuers with transfer callbacks disabled. [Runnable Reown and Privy hosts](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#send-one-private-non-fungible-asset)

Use the host's private store for the original note file and operation handle. In this example `selected` is the inventory row the user chose, `recipient` is the intended Miden address, and `screen.signal` expires when the user leaves the screen or changes wallet. The app opens the session with a durable `onOperationUpdate` handler to record later transaction IDs and deadlines. [Set up operation storage](#recover-an-operation-after-a-reload)

```ts
import type { PrivateNonFungibleSendReview } from '@gotty/miden'

const { issuerId, vaultKey, value } = selected
const review: PrivateNonFungibleSendReview = await session.preparePrivateNonFungibleSend({
  to: recipient,
  asset: { issuerId, vaultKey, value },
  signal: screen.signal,
  confirmDisclosure: (details, signal) => ui.confirmPrivateSendDisclosure(details, signal),
  saveNoteFile: (file, signal) => transfers.saveOriginal(review.operation, file, signal),
})
let confirmed = false
try {
  confirmed = await ui.approveSend(review, screen.signal)
} finally {
  if (!confirmed) session.cancelReview(review.id)
}
if (confirmed) await session.authorize(review.id, screen.signal)
```

Show the sender, recipient, piece, fee and fee issuer before authorizing. Guardian receives the private note and signed summary. The RPC receives sync queries and the proven transaction. In remote mode the prover receives the witness. The SDK checks current ownership and the signed vault debit. It waits for the original file and operation storage callbacks before requesting a spending signature. The recipient pays a separate fee when claiming. [Private note disclosure](#deliver-a-private-payment)

On the original device or another device signed in with the same EVM account, load the sender's saved `{ operation, file }` and call `session.getPrivateSendReceipt({ operation, file, signal })`. A receipt links the exact piece and output to the sender's canonical transaction and block. Release the original note and its ID to the intended recipient after this succeeds. Give the recipient the expected issuer, vault key and value through their order so they can compare these terms during the claim. Keep the sender's portable backup private. [Recipient API](#claim-one-private-non-fungible-asset)

If the receipt is pending, follow the saved operation. For a handle containing only an approval, the user can explicitly choose `session.restoreSignedPrivateNonFungibleSend({ operation, file, confirmDisclosure, signal })`. Review it again before `authorize`. This path verifies the signature already recorded by Guardian and reconstructs the original note. A transaction ID belongs to the existing submission and should be tracked to confirmation. A fresh call to `preparePrivateNonFungibleSend` creates a new note. [Recover a private funding approval](#send-one-private-note-with-several-fungible-assets)

## Claim one private note with several fungible assets

Use `session.preparePrivateFungibleClaim` when a wallet host expects one private payment or refund in more than one currency. Supply the original note ID, its unmodified `Note.serialize()` or `.miden` bytes, and the complete list of issuers and amounts from the order. The SDK accepts one to sixteen distinct fungible issuers in integer base units. A Bech32 testnet address and its hex ID identify the same issuer. The Miden React adapter at 0.17.8 represents a consume request with one issuer and one amount. Apps that own the wallet UI can call this method on their Gotty session. [Miden note assets](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/note/assets.rs#L17-L60) · [Miden consume request](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts#L36-L62)

```ts
const review = await session.preparePrivateFungibleClaim({
  noteId: refund.noteId,
  noteBytes: originalFile,
  expectedAssets: refund.lines.map(line => ({
    faucetId: line.issuerId,
    amount: BigInt(line.baseUnits),
  })),
  signal: screenLifetime.signal,
  confirmDisclosure: (details, signal) => ui.confirmPrivateNoteLookup(details, signal),
})
if (await ui.confirmCreditsAndFee(review, screenLifetime.signal)) {
  await session.authorize(review.id, screenLifetime.signal)
} else {
  session.cancelReview(review.id)
}
```

The first prompt shows the complete credits, destination and services. The SDK checks the P2ID script, recipient and exact assets on the device before this prompt. With consent, it looks up the note ID, verifies the block inclusion path and checks its nullifier. The resulting review includes the authenticated creator (`senderId`), the recipient (`recipientId`) and each gross credit in `assets`, in the original note order. The spend approval identifies the locally reproduced transaction summary. Guardian receives the complete input note with that approval. Validators receive the transaction inputs. Remote proving also sends the witness to the prover. [Service disclosure and lookup](#claim-a-private-payout-supplied-by-an-app)

Show the network fee once, with its `feeFaucetId`. For a payment of 1,000 USDCx base units and 1 unit of another token with a fee of 126 USDCx base units, the balance changes are +874 and +1. A credit equal to the fee has zero net change. A smaller native credit uses part of the account’s existing native balance. When the note carries only other currencies, show the full native fee as a separate debit. Resolve display decimals by issuer. [Displaying other fungible tokens](#transfer-another-fungible-token)

Save the latest operation handle through `onOperationUpdate`, including the transaction ID before broadcast. A second device can open the same account and pass that handle to `getOperationStatus` to verify its receipt. Preparing a fresh review also requires the original note and its order terms. A spent nullifier establishes that the note was consumed. The original operation handle ties a confirmed receipt to the specific claim. [Recover a saved operation](#recover-an-operation-after-a-reload) · [Concurrent sessions](#use-the-same-account-on-two-devices) · [Try it with Reown or Privy](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#claim-one-private-note-with-several-currencies)

If publishing a signed approval returns `ApprovalPublicationError`, the same open session can call `resumeSignedApproval(review.id, signal)` to deliver the retained approval. For a previously published claim, set `reusePendingProposal: true` only when intentionally recovering that note. This method checks the Guardian v2 proposal against the authenticated serialized note before importing it, including when the supplied original is an Expected file. The single-issuer `preparePrivateClaim` API can still open older proposals. [Interrupted approvals and receipts](#recover-an-operation-after-a-reload)

## Claim one private non-fungible asset

Use `session.preparePrivateNonFungibleClaim` to receive one piece from a standard private pay-to-ID note. The delivery supplies the original note ID and its serialized note or `.miden` file (up to 64 KiB). Take the expected issuer, vault key and value from the order the user accepted. Both words are complete 32-byte hex strings. Two pieces can share the same visible label, and a different value can occupy the same vault key. [Miden asset identity](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/asset/vault/asset_id.rs#L309-L350) · [Runnable Reown and Privy example](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#claim-one-private-non-fungible-asset)

```ts
import { toTestnetAccountId } from '@gotty/miden/dapp'

const expectedSender = toTestnetAccountId(order.sellerMidenAddress)
const review = await session.preparePrivateNonFungibleClaim({
  noteId: delivery.noteId,
  noteBytes: originalFile,
  expectedAsset: {
    issuerId: order.item.issuerId,
    vaultKey: order.item.vaultKey,
    value: order.item.value,
  },
  confirmDisclosure: (details, signal) => ui.confirmPrivateNoteLookup(details, signal),
  signal: screenLifetime.signal,
})
let approved = false
try {
  approved = review.senderId === expectedSender &&
    await ui.confirmPieceAndFee(review, screenLifetime.signal)
} finally {
  if (!approved) session.cancelReview(review.id)
}
if (approved) await session.authorize(review.id, screenLifetime.signal)
```

The example order identifies the seller as the account creating the note. For an order fulfilled by a marketplace, use the expected fulfillment account. `review.senderId` identifies the authenticated note creator. `review.asset.issuerId` identifies the collection. Show the recipient, complete asset and native fee (`fee` in base units of `feeFaucetId`) before approval. The receiving account needs enough native balance for the fee.

The host first matches the account, P2ID script and asset on the device. With permission it looks up the note ID on the RPC, verifies the inclusion proof and checks whether the note is spent. The review reproduces the vault credit and fee debit. Guardian receives the full note when the approval is published, and validators receive the transaction inputs. In remote mode the prover receives the witness. This method supports standard assets from issuers with transfer callbacks disabled. [Account ID callback flag](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/account/account_id/v1/mod.rs#L455-L456) · [Guardian claim reconstruction](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2126-L2190)

Save the operation handle with the order through `onOperationUpdate`, retaining the transaction ID as soon as the SDK supplies it. Another device can open the same account and query `getOperationStatus(handle)` for that claim. Keep the original file and order if you need to prepare again. With `reusePendingProposal: true`, the SDK looks for a matching Guardian v2 proposal containing the original note. An empty listing can produce a fresh local review. When resuming a saved order, compare `review.id` with `handle.proposalId` and cancel a different review. An incompatible stored recipe for this exact input can reject. If the saved handle already includes a transaction ID, track it with `getOperationStatus`. If publication of a signed approval is interrupted in this session, `resumeSignedApproval(review.id, signal)` uses its retained signature. [Recover a saved operation](#recover-an-operation-after-a-reload) · [Concurrent sessions](#use-the-same-account-on-two-devices)

## Use Miden's React WalletProvider in a checkout

A Miden dapp embedded in an EVM app can use its existing `WalletProvider` and `useWallet` for a public P2ID payment. The EVM app opens the selected wallet's Miden account and grants its address to the checkout frame with `attachPaymentFrame`. The user chooses when to connect and approve a payment. [Set up the wallet host](#accept-a-payment-request-from-a-miden-dapp) · [Run the two-origin React example](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#use-the-miden-react-walletprovider-for-a-public-purchase)

In the merchant app, install the adapter's peer alongside your Miden React dependencies.

```sh
npm install --save-exact @miden-sdk/miden-wallet-adapter-base@0.17.8 @miden-sdk/miden-wallet-adapter-react@0.17.8 @miden-sdk/react@0.17.8
```

The official React entry in 0.17.8 also loads Miden WASM when imported with its default browser configuration. In a checkout that delegates execution to its wallet host, point the **merchant's Vite build** at Miden's public lazy entry. This avoids downloading the approximately 21 MB WASM file in the merchant frame. The wallet host has its own build and handles Miden execution. The reference app uses TypeScript strict mode with `skipLibCheck: true`, as the 0.17.8 upstream packages have declaration errors when TypeScript checks their library files. [Miden's eager and lazy entries](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/README.md#timing-model--eager-vs-lazy) · [Example configuration](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/vite.config.ts)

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

Replace `https://wallet.example` with the exact origin that embeds the Miden app. Each balance request prompts again. Connecting and sharing balances use the host's existing Miden session and require zero spending signatures. To match the issuer to a token in your app, use `toTestnetAccountId(row.faucetId)`. Its integer balance is `BigInt(row.amount)`. Use `row.faucetId` directly as the issuer in a Miden send or consume request whose amount fits the official adapter's safe integer range. [Runnable example](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#read-fungible-balances-with-the-miden-react-walletprovider) · [React component](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/adapter-checkout/FungibleBalances.tsx)

### Read the public note for a purchase

Enable `publicPaymentOutput` in the wallet host when granting a merchant access to the output of its own public payments. In the merchant, supply a lookup for an existing invoice. Scope that lookup to the configured wallet host, selected payer and transaction hash. The same browser can then retrieve a purchased note after reloading and reconnecting, including after the recipient has claimed it. The host needs its own original invoice reservation. A fresh device needs authenticated host-side records to establish that the purchase belongs to the merchant. [Runnable example](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#use-the-miden-react-walletprovider-for-a-public-purchase)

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

Use this when an app already holds a private P2ID payout for the connected user. The payout must contain one fungible asset. The wallet verifies its creator, recipient, issuer, amount and network fee before requesting the user’s EVM spend signature. Give the merchant the `privateP2idClaim` permission when attaching its frame and keep the disclosure and approval prompts in the wallet host. [Host setup and service disclosures](#claim-a-private-payout-supplied-by-an-app) · [Runnable React example](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#claim-a-private-payout-with-the-miden-react-walletprovider)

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

An Expected file can omit its creator. If the file’s details and the metadata supplied by the RPC do not establish the note’s identity, the host keeps the original order available. After checking its status, the user can re-open that order with its exact original bytes. If the wallet asks to look up the note, declining that disclosure records a refusal without a second note lookup or spend signature. A financial operation already recorded for the order returns its existing status. [How the wallet authenticates a private note](#claim-a-private-payout-supplied-by-an-app)

### Pay a merchant privately with useWallet

Use this when the checkout controls a known Miden receiving account and can keep the original private note. Register a `GottyWalletAdapter` with Miden's `WalletProvider`. In the wallet host, configure the same receiving account for this merchant origin, a durable outbox and the payment and file-delivery reviews. [Configure the wallet host](#send-a-private-payment-to-a-merchant) · [Run the React checkout](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md#pay-a-merchant-privately-with-the-miden-react-walletprovider)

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

The host asks again before releasing the file. The merchant's save callback must commit the exact bytes before returning. If that save fails or the acknowledgement is lost, keep the financial receipt and repeat **Receive private note** for the same invoice. An acknowledgement establishes delivery to the merchant's store. Claiming the funds is a separate operation by the receiving account. [Claim the received note](#claim-a-private-payout-with-usewallet) · [How private delivery works](#send-a-private-payment-to-a-merchant)

The React example uses its own inbox in the merchant origin's IndexedDB in the payer's browser. Reconnect the same account and select the original invoice to download its copy. To recover a 0.11 order into a new inbox, use the original invoice ID with the upgraded host and request delivery again. The host verifies the funding and asks permission to release the original bytes. In a deployed checkout, `persistOriginal` can wait for an authenticated merchant inbox to commit the original against that order. The receiving service then retains its copy when the payer clears the browser.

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
      const approved = await ui.confirmPrivateSend({ origin, requestId, review }, signal)
      if (approved) checkoutProposals.set(review.id, review.operation.nonce)
      return approved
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

The payer’s outbox and the merchant’s inbox each hold private note material. The built-in outbox stores the original in the host origin's IndexedDB, accessible to code on that origin. The merchant selected for delivery can read the amount, issuer, recipient and note details. The wallet also discloses the configured Guardian, prover, RPC and validator roles before preparing the spend. The file crosses to the granted merchant frame only after the wallet verifies funding and the user approves that delivery. The host keeps its original after acknowledgement. [Run both sides of the checkout](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/examples/README.md) · [Private payment service disclosures](#deliver-a-private-payment)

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

The default journal and outbox share rows across tabs in the same browser. To support simultaneous checkout on multiple devices, a host can supply an authenticated shared journal and outbox for its user. Their first reservation for an order or proposal must be atomic, and `save` must resolve after the original is durable. Restore from a trusted backup when the original browser data is gone. Opening an account on a fresh device recovers its on-chain state. Recovering a private file requires one of the retained copies. [Account sessions on two devices](#use-the-same-account-on-two-devices) · [Darwin's private file delivery](https://docs.darwin.market/developers/client-notes#the-durable-handoff)

If a new device has the authenticated outbox and an empty journal, the same merchant can call `getPaymentStatus(invoice.id)` to verify funding. This also recovers the block when the journal has only the proposal confirmation. The wallet checks the granted recipient and any transaction ID and expiry recorded for that order. The status read returns the receipt without delivering the file or opening a wallet prompt. The merchant calls `receivePrivatePayment` separately to obtain its copy.

## Transfer another fungible token

Identify the token by its issuing faucet account. Pass an amount as a positive `bigint` in that token's base units. The SDK accepts a testnet Bech32 address or a hex account ID as `faucetId` and returns the canonical hex ID in reviews. The chain charges the fee in the native asset identified by `session.tokenId`.

```ts
const session = await connectMiden({
  wallet,
  signal: lifetime.signal,
  noteFaucets: [faucetId],
})
const state = await session.refresh()
const available = state.account.assets.filter(asset => asset.kind === 'fungible')
showBalances(available) // Each entry has its own issuerId and bigint amount.

const review = await session.prepareSend({
  to: recipientMidenAddress,
  faucetId,
  amount: 375n,
})
if (await confirmPayment(review.amount, review.faucetId, review.fee, review.feeFaucetId)) {
  await session.authorize(review.id)
} else {
  session.cancelReview(review.id)
}
```

The recipient can enable discovery for specific faucets with `noteFaucets: [faucetId]`, or use `'all'` for a wallet that displays every supported fungible payment. `refresh()` and `watchAccount()` apply the same selection. The existing `balance` and `notes` fields continue to describe the native asset. To review a payment from `state.fungibleNotes`, pass its `id` and `faucetId` to `prepareClaim(note.id, { faucetId: note.faucetId, confirmDisclosure })`. The app then displays both assets from the review and asks the user to authorize. Omitting `faucetId` selects the native asset for a send, claim or private file import.

Use the token's verified decimal precision for display. If the app has no metadata for this issuer, show its faucet ID and base units. A token's symbol alone cannot identify it. An account that claims another issuer's token needs a native balance to cover the claim fee. Only add or subtract `review.fee` from `review.amount` when the two faucet IDs match. [Miden token registry](https://github.com/0xMiden/token-list) · [Fungible asset identity](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/asset/fungible.rs)

For a private payment set `visibility: 'private'` and provide the same disclosure and file-delivery callbacks used for USDCx. The recipient imports the original bytes with `importPrivateNote(bytes, expectedNoteId, { faucetId: expectedFaucetId })`. The recipient can compare that issuer with the payment instructions. The SDK checks the asset in the file and authenticates the note against Miden before a claim.

## Create a private swap offer

A funded Gotty account can offer one fungible asset for an exact amount of another. Anyone who receives the private offer file can fill the entire order at that price. Once the creation transaction lands, the offered funds stay in the standard SWAP until it is filled. The approval's expiry block applies to creating the offer. [Miden SWAP script](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/asm/standards/notes/swap.masm)

```ts
const review = await session.prepareSwapOffer({
  offer: { faucetId: session.tokenId, amount: 1_000n }, // 0.001 testnet USDCx
  request: { faucetId: otherFaucetId, amount: 1n },
  confirmDisclosure: (details, signal) => ui.confirmOfferDisclosure(details, signal),
  saveOfferFiles: (files, signal) => storage.saveMakerBackup(files, signal),
})

if (await ui.confirmOffer(review)) {
  await session.authorize(review.id)
} else {
  session.cancelReview(review.id)
}
```

`ui` and `storage` belong to the host app. Show both issuers, integer amounts, maker address, fee and approval expiry. `review.id` identifies the Guardian proposal. `review.noteId` identifies the Miden offer that the taker will fill. The SDK builds the standard SWAP, checks the maker's P2ID return, vault and fee, and verifies that the transaction preserves the account code and signer policy. The selected EVM wallet and Guardian authorize the creation. A Guardian operator can apply its own policy to the `swap_offer` proposal type. [Guardian custom proposal API](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/README.md#custom-proposal-types)

The disclosure covers the configured services. Guardian receives a signed summary containing the **full private offer**, including its serial, price and return conditions. Miden's validators can decrypt the transaction inputs. In remote mode the prover receives the witness. Until the maker authorizes a new offer, its review stays on the device.

`saveOfferFiles` receives the original `offerFile`, `returnFile`, maker and proposal IDs, offer note ID and terms. Resolve only after **both files** are saved. A failed save stops before a spend signature or proposal write. Key the save by proposal ID so resuming the same review can reuse the backup. Persist the operation handle via `onOperationUpdate` alongside the backup. After confirming inclusion, deliver **only the offer file and its original note ID** through the chosen private channel. The maker keeps the backup. The Reown and Privy example lets the maker download and verify a portable copy. [Runnable example](https://github.com/0xrouss-miden/gotty/tree/sdk-v0.19.0/examples#try-a-private-swap)

When sharing from a reopened backup, first use `importSwapReturn` to validate the files and establish that the funded offer is still awaiting a fill. Then call `await session.verifySwapOfferCreation(savedHandle, backup.noteId)` with the user's permission. This makes one authenticated Guardian lookup by account and nonce. It checks locally that the canonical creation with that proposal ID funded that exact offer. Enable the taker download only when the check returns `true`. Two offers from the same maker can request the same payment.

### Recover the return on another device

Open the same EVM-backed Miden account on the new device and load the maker's backup. A return's final ID includes the taker who filled the offer. The two saved files let the maker find that ID without contacting the taker.

```ts
let returnFaucetId: string | undefined
const result = await session.importSwapReturn({
  noteId: backup.noteId,
  offerFile: backup.offerFile,
  returnFile: backup.returnFile,
  confirmDisclosure: (details, signal) => {
    returnFaucetId = details.expectedAsset.faucetId
    return ui.confirmReturnLookup(details, signal)
  },
})

if (result.status === 'imported' && returnFaucetId) {
  const claim = await session.prepareClaim(result.noteId, {
    faucetId: returnFaucetId,
    confirmDisclosure: (details, signal) => ui.confirmClaimDisclosure(details, signal),
  })
  if (await ui.confirmClaim(claim)) await session.authorize(claim.id)
  else session.cancelReview(claim.id)
}
```

The lookup checks the original pair of files against the connected maker and offer ID. Its disclosure gives the app both legs decoded from those files in `offeredAsset` and `expectedAsset`. With consent, the SDK asks the RPC for the offer, a 16-bit nullifier prefix and the maker's note tag at the reported fill block. It reconstructs the return from the actual sender, verifies its inclusion and imports a unique matching P2ID. This lookup uses the RPC's index coverage. The claim has its own approval, fee and receipt.

| Result | What the app can show |
| --- | --- |
| `awaiting-offer` | The RPC has yet to report the original offer. |
| `awaiting-fill` | The offer was included and the RPC has yet to report its consumption. |
| `unresolved` | The RPC reported the block that consumed the offer, but its results did not identify one authenticated return. Keep the backup for another lookup. |
| `imported` | The returned note ID is available for a claim. |
| `consumed` | The matching return note was already consumed. |

### Restore a signed creation

If Guardian stored the maker's signature but the original browser closed before Guardian acknowledged a candidate, a new device can present the same creation review. Supply the saved operation handle and complete maker backup. Gotty verifies the two note files and their human-readable terms before asking for permission to contact Guardian. It then fetches the selected proposal, rebuilds the signed summary and verifies the recorded wallet signature. Continuing uses that signature. Aborting before the acknowledgment request leaves the device stops that request. If an acknowledgment may already have reached Guardian or the operation has a transaction ID, check the original handle with `getOperationStatus`. [Status and receipts](#recover-an-operation-after-a-reload)

```ts
const restored = await session.restoreSwapOffer({
  operation: savedHandle,
  files: backup,
  confirmDisclosure: (details, signal) => ui.confirmOfferDisclosure(details, signal),
})
if (await ui.confirmContinue(restored)) await session.authorize(restored.id)
else session.cancelReview(restored.id)
```

## Accept a private swap offer

`session.prepareSwapFill` accepts a standard Miden `SWAP` with two distinct fungible issuers and a private P2ID return to the maker. Supply the original offer ID from the maker or order and the binary Miden note file. Both a complete note with proof and a file containing its private details are supported. The maker keeps the expected return note details generated when creating the offer. [Miden SWAP and return note](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/src/note/swap.rs#L189-L196)

```ts
const review = await session.prepareSwapFill({
  noteId: order.noteId,
  noteBytes: new Uint8Array(await offerFile.arrayBuffer()),
  confirmDisclosure(details, signal) {
    // Both amounts are bigint in their respective issuers' base units.
    if (details.pay.faucetId !== order.pay.faucetId || details.pay.amount !== order.pay.amount ||
        details.receive.faucetId !== order.receive.faucetId || details.receive.amount !== order.receive.amount) {
      return false
    }
    return ui.confirmPrivateSwapData(details, signal)
  },
})

// Show the maker, both issuers and amounts, the return note ID, and the native fee.
if (await ui.confirmSwap(review)) {
  await session.authorize(review.id)
} else {
  session.cancelReview(review.id)
}
```

The disclosure callback runs before the SDK looks up or imports this offer. Show the host origin, selected account and services in that prompt. On consent the RPC receives the original note ID and sync queries. The SDK checks inclusion against its block and verifies the return recipient against the maker. To reuse an earlier draft it filters Guardian's proposal list locally and verifies only a matching draft. For a new proposal, Guardian receives the full input note when the wallet approves publication. If the host selected remote proving, the prover then receives the witness. Miden RPC submits the proof with encrypted inputs for the validators. The public SWAP tag reveals a prefix of each issuer. [SWAP tag](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/src/note/swap.rs#L201-L237) · [Guardian consume proposal](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2135-L2182)

For a new order, pass `reusePendingProposal: false` to create a fresh proposal at the current account nonce. Pass the order's `signal` to bind preparation and its resulting review to that permission. Aborting rejects preparation promptly and prevents authorization of that review. A Miden or Guardian call already in progress can finish, including an import into the wallet's local store. The SDK keeps the store reserved until that call returns and checks the signal before starting its next lookup, import or preview. If the account is busy with an earlier attempt, reconcile that attempt using its own operation handle.

The wallet rebuilds the fill locally at the synced chain tip using the block and salt bound by the proposal. It checks the input, the private return, the fee and all account changes before asking the EVM wallet to sign. `review.paybackNoteId` identifies the P2ID created **if the fill confirms**. Another taker can fill the offer first. After an interrupted submission, use the saved operation handle to find the original fill. The maker claims its return in a separate transaction using its saved note details and the actual return ID. The Reown and Privy examples walk through the taker's side. [Runnable examples](https://github.com/0xrouss-miden/gotty/tree/sdk-v0.19.0/examples)

## Read account history

`session.getHistory()` returns canonical transactions from Guardian, newest first. The default page contains up to 50 entries. For a “Load more” button, keep the opaque cursor returned by the previous page. Page sizes range from 1 to 500. [Guardian history API](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/guardian-client/src/types.ts)

```ts
const first = await session.getHistory({ limit: 20 })
showHistory(first.entries)
if (first.nextCursor) {
  const next = await session.getHistory({ limit: 20, cursor: first.nextCursor })
  appendHistory(next.entries)
}
```

## Recover an operation after a reload

Each send, claim or swap review exposes a JSON-safe `review.operation`. Pass `onOperationUpdate` to `connectMiden` to save it before the wallet is asked to approve. The SDK calls the same hook with the exact transaction ID and proof expiry before broadcasting. It awaits each save. If storage rejects, authorization or submission stops at that checkpoint.

```ts
import { connectMiden, type OperationHandle } from '@gotty/miden'

const session = await connectMiden({
  wallet,
  signal: lifetime.signal,
  onOperationUpdate(handle) {
    // Separate keys preserve the richer checkpoint across tabs and retries.
    const key = ['gotty', handle.network, handle.guardianCommitment, handle.accountId,
      handle.proposalId, handle.txId ?? 'review'].join('/')
    localStorage.setItem(key, JSON.stringify(handle))
  },
})

// After reopening the same account, read a checkpoint selected from your app's journal.
const entry = localStorage.getItem(checkpointKey)
if (entry) {
  const operation: OperationHandle = JSON.parse(entry)
  const result = await session.getOperationStatus(operation)
  if (result.status === 'confirmed') showReceipt(result.receipt)
  else showOperationStatus(result.status)
}
```

These records identify private account activity. Keep them within the user's app storage and accept only handles your app saved from the SDK. No note bytes, amounts, recipients, signatures or proofs are included. A separate device needs access to a saved handle to query that operation. A saved review handle alone is enough to recognize its eventual canonical Guardian delta. The enriched checkpoint also permits an exact Miden RPC transaction lookup. An active session can recognize its own execution ID on chain before Guardian marks the delta canonical.

| Status | Evidence |
| --- | --- |
| `confirmed` | Guardian's canonical summary matches the restored proposal. The receipt also includes a transaction ID and block when the saved ID matches the transaction ID reconstructed from the canonical account and note commitments, and Miden RPC reports that transaction for the same account. Older Guardian deltas can support a proposal-only receipt. |
| `pending` | Guardian still knows the matching delta as pending, candidate or retained for reconciliation. |
| `replaced` | A different proposal became canonical at this account nonce. |
| `expired` | The saved proof missed its full inclusion window. Guardian's canonical account was still below the reviewed nonce and showed no live delta for the review. |
| `unknown` | Available records cannot establish an outcome, including an unavailable service or an approval whose transaction ID was never saved. An elapsed approval window alone cannot establish that a payment failed. |

Lookup only reads status. After submission loses its response, keep the same handle and check again. Creating another payment always requires a fresh review decision. [Miden transaction ID](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/transaction/transaction_id.rs) · [Guardian delta lookup](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/get_delta.rs) · [Guardian proposal cleanup](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2632-L2647)

### Resolve an expired Guardian candidate

Use this flow when a transaction still occupies the account's next nonce after its signed approval expires. Give the wallet owner the original operation handle from the app's journal. `inspectExpiredCandidate` uses the existing read session to compare Guardian's account and queue with the signed summary, the account proof and the account's transactions on Miden. Inspection is available on any device connected to that same account. A session grants access to private account data, so handle the identifiers in its checkpoint as private activity records. [Concurrent sessions](#use-the-same-account-on-two-devices)

```ts
import type { CandidateAbandonmentCheckpoint, ExpiredCandidateReview } from '@gotty/miden'

const inspection = await session.inspectExpiredCandidate(operation, { signal })
// Display the account, Guardian, nonce, proposal, transaction, commitments and signed block range.
if (inspection.status === 'eligible') showCandidateReview(inspection.review)
else showCandidateStatus(inspection)

async function saveCheckpoint(value: CandidateAbandonmentCheckpoint, signal: AbortSignal) {
  signal.throwIfAborted()
  const key = ['gotty', 'candidate', value.network, value.guardianCommitment, value.accountId,
    value.proposalId, value.candidateTimestamp, value.phase].join('/')
  localStorage.setItem(key, JSON.stringify(value))
}

// Call from the owner's confirmation button with the exact review the session issued.
async function onConfirm(review: ExpiredCandidateReview) {
  // The owner has reviewed and explicitly accepted the effect on dependent operations.
  const result = await session.requestCandidateAbandonment(review, { acceptDependentOperationRisk: true, saveCheckpoint, signal })
  if (result.status === 'acknowledged' && !result.persisted) offerPrivateExport(result.checkpoint)
  showCandidateStatus(result)
}

// On a second device, open the same account and import the owner's saved checkpoint.
const observed = await session.getCandidateAbandonment(checkpoint, { signal })
showCandidateStatus(observed)
```

An eligible review requires the original transaction to be absent throughout its signed window, the chain tip to be past expiry, the previous account commitment to be current and Guardian's queue to contain just that candidate. The review reports whether the queue accepted further submissions at the time of inspection. The SDK scans up to 4,096 blocks per inspection. A missing page, a longer window or a disagreement between services gives `inconclusive`. Transfers prepared by Gotty normally have a much shorter approval window. [Guardian candidate queue](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/get_state_tail.rs)

Ask the owner to accept that an operation another device queues behind this candidate could lose the account state it depends on. Guardian may then retain or discard the dependent operation. Request this consent for each review, including when the queue currently refuses new submissions. Guardian checks the named candidate, and its quarantine can outlast the device's last read. [What Guardian does with a dependent candidate](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/jobs/canonicalization/processor.rs#L929-L956)

The SDK calls `saveCheckpoint` before it opens the owner wallet. If the save fails or the user rejects the request, the app can inspect the operation again. The owner authorizes one Guardian HTTP request. The app displays the review before the wallet opens its typed `GuardianRequest` prompt. Once Guardian acknowledges the request, the SDK calls the writer again with the acknowledgement. If the reply is lost, keep the earlier checkpoint and query its status. A new attempt requires a fresh inspection and another explicit owner action. [Guardian request and quarantine](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/guardian-client/src/http.ts#L754-L848)

| What the app observes | What to show |
| --- | --- |
| `notExpired` on inspection | Show the latest observed block and the signed expiration. |
| `requestUnknown` on submission, or `requestUnconfirmed` on a later read | The original candidate is identifiable. Request acceptance is unconfirmed. An imported acknowledgement by itself cannot establish whether Guardian received the request. |
| `acknowledged` on submission, or `waiting` on a read | Guardian received the request. A live acknowledgement for this candidate and session supports the waiting state. The account can stay locked during quarantine. |
| `landed` | Show the original transaction and the verified block. |
| `abandoned` | Guardian discarded this exact candidate. Refresh the account and reread the original note before offering a new claim. |
| `replaced` | Another transaction occupied the nonce. Show the account state and keep the original operation in the journal. |
| `retained` | Guardian has taken the candidate out of its active queue and kept it for reconciliation. Keep the original operation in the journal. |
| `inconclusive` | The available Guardian and chain evidence cannot establish the outcome. Keep the checkpoint for another read. |

If the wallet disconnects before the HTTP request goes out, the call ends with the session's cancellation reason. A Guardian read already in progress may finish in the background. After dispatch, the original caller can still receive the outcome. An `acknowledged` result with `persisted: false` contains the verified acknowledgement. Offer to save that checkpoint for its original account. A `requestUnknown` result contains the pre-signature checkpoint. Each lets the owner resume on another device.

The recovery request changes the Guardian queue. Any later transfer or claim has its own review and spending signature. Reading the checkpoint on a second device uses that device's own Guardian session. [Private note claim](#send-usdcx-and-claim-notes)

### Resend a transaction from the same session

If the node could not acknowledge submission, call `refresh()`. When `retrySubmission` is present, show its ID and expiry and let the user choose whether to resend. The session checks Guardian, inclusion and expiry again. For a claim or swap it also checks whether the input was consumed. The RPC receives a 16-bit nullifier prefix and the client matches the full value locally. The session can then resubmit the saved proof and its original execution result once. Both deliveries identify the same transaction and use the same approval. Closing or reloading the tab releases the proof. The saved operation handle remains available for status lookups. [Miden submission behavior](https://github.com/0xMiden/rust-sdk/blob/v0.17.5/crates/rust-client/src/transaction/mod.rs#L799-L838) · [Miden nullifier lookup](https://github.com/0xMiden/rust-sdk/blob/v0.17.5/crates/rust-client/src/rpc/mod.rs#L553-L574)

```ts
const state = await session.refresh()
const retry = state.retrySubmission
if (retry && await ui.confirmResend(retry.txId, retry.txExpiresAt)) {
  await session.retrySubmission(retry.txId)
}
```

When `state.retryProof` is true, the remaining step is proof generation. A user can choose `session.retryProof()` to prove the existing execution and submit it. Keep status polling read-only and bind both retry actions to a user gesture.

## Deliver a private payment

Set `visibility: 'private'` to create a private P2ID note. Present the provider URLs and the following disclosures before returning `true` from `confirmDisclosure`.

- **Guardian and prover.** When a new proposal is approved, Guardian receives the recipient, faucet, amount and salt for a send, or the full input note for a claim. With local proving the browser worker generates the proof. With remote proving the configured service receives the transaction witness. [Guardian proposal builders](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2134-L2256) · [Miden remote prover](https://github.com/0xMiden/miden-client/blob/v0.17.5/crates/rust-client/src/remote_prover/tx_prover.rs)
- **Miden RPC.** Chain sync queries use tracked account IDs, note tags and nullifier prefixes. For a new send, the SDK exports the private file from the reviewed output locally. Exporting an earlier Guardian draft can query its output note ID. Recipient import looks up that ID. A claim can request an input note's ID if its proof is missing. The portable file stays with the recipient's client during import. [Chain sync](https://github.com/0xMiden/miden-client/blob/v0.17.5/crates/rust-client/src/sync/mod.rs#L5-L15) · [P2ID construction](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/transaction/p2id.ts) · [Claim proof lookup](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/transaction/noteAuthentication.ts)
- **Submission and chain visibility.** The node receives the proven transaction and transaction inputs sealed to the validator set. Validators can decrypt those inputs. The transaction identifies the executing account. Private output IDs and metadata, including sender and tag, and spent-note nullifiers are visible on chain. [Miden submission](https://github.com/0xMiden/miden-client/blob/v0.17.5/crates/rust-client/src/transaction/mod.rs#L805-L848)

```ts
const review = await sender.prepareSend({
  to: recipientMidenAddress,
  amount: 1_000_000n,
  visibility: 'private',
  confirmDisclosure: (info, signal) => showPrivatePaymentConsent(info, signal),
  saveNoteFile: (file, signal) => protectedOutbox.save(file, signal),
})
if (await confirmWithUser(review)) await sender.authorize(review.id)
else sender.cancelReview(review.id)
```

The private review includes its original `noteId`, recipient, amount and fee. Implement `saveNoteFile` with durable storage chosen by the user. Key each file by `proposalId` and `noteId` and resolve after persistence succeeds. Retrying authorization on the same open review supplies a fresh copy of the original bytes. After a reload, redeliver the saved copy from the outbox. A rejected or canceled save prevents the wallet signature. A saved file can exist for an unsubmitted or expired proposal. Check the original payment's status before preparing another. [Guardian note-file export](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2620-L2682)

The recipient needs the original note bytes and `noteId`. Deliver them through the recipient's chosen confidential channel. The demo's JSON file carries `{ version: 1, noteId, faucetId, bytes }`, with `bytes` encoded as Base64. Earlier native files omit `faucetId`. The recipient confirms the expected issuer before importing. Keep a protected copy for redelivery or import on another device.

```ts
const result = await recipient.importPrivateNote(noteFileBytes, expectedNoteId)
if (result.status === 'imported') {
  const review = await recipient.prepareClaim(result.noteId, {
    confirmDisclosure: (info, signal) => showPrivatePaymentConsent(info, signal),
  })
  if (await confirmWithUser(review)) await recipient.authorize(review.id)
  else recipient.cancelReview(review.id)
}
```

A pre-inclusion file contains note details and a tag. An `awaiting-inclusion` result means the node has yet to supply the matching metadata and proof. Keep the same bytes and ID and retry the import after confirmation. The SDK checks the P2ID target, asset and canonical note commitment before importing the authenticated note. Reimporting preserves one local record. A `consumed` result means the note has already been spent. [Miden note-file format](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/src/models/note_file.rs)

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

Supply `onStepUp` for embedded wallets that require additional verification. The UI can request the email code with `challenge.send?.()`, call `challenge.verify(code)` for email or TOTP, or `challenge.verify('')` for a passkey. Resolve the dialog after verification and dismiss it when the signal aborts. [Demo integration](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/demo/src/ui/session.tsx)

For external accounts, the adapter subscribes to Dynamic's account and disconnection events and checks the selected address before and after each signature. An observed loss closes every session using that adapter. When the user reconnects, build a fresh adapter from the current wallet. If a wallet omits disconnection events, abort the host signal as soon as the app observes a selection change or logout.

For external wallets, the host completes any MFA required at Dynamic sign-in before calling the adapter. Embedded-wallet signing challenges use `onStepUp`. The pilot's live sandbox runs used sign-in MFA disabled. [Verified Dynamic configurations](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/demo/README.md#testnet-evidence)

When migrating from the private `@gotty/miden-dynamic@0.1.2` archive, install this release of `@gotty/miden` and use the imports above. The existing signer commitment and Miden account derivation carry over from the pilot. [Install the SDK](#install-in-another-app)
