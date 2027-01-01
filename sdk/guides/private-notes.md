# Private payments and note files

[SDK quickstart](../README.md)

- [Deliver a private payment](#deliver-a-private-payment)
- [Read the private note inbox](#read-the-private-note-inbox)
- [See whether a private payment was claimed](#see-whether-a-private-payment-was-claimed)
- [Send one private note with several fungible assets](#send-one-private-note-with-several-fungible-assets)
- [Send one private non-fungible asset](#send-one-private-non-fungible-asset)
- [Claim one private note with several fungible assets](#claim-one-private-note-with-several-fungible-assets)
- [Claim one private non-fungible asset](#claim-one-private-non-fungible-asset)

## Deliver a private payment

Use the [selected network](./networks.md#amounts-and-saved-data) on both sides. Retain the complete returned file record, including the network and genesis on Mainnet. Agree on the deployment, recipient, issuer, amount and note ID through a trusted channel before sharing or importing the raw bytes. A native note file alone cannot identify its chain.

Set `visibility: 'private'` to create a private P2ID note. Present the provider URLs and the following disclosures before returning `true` from `confirmDisclosure`.

- **Guardian and prover.** When a new proposal is approved, Guardian receives the recipient, faucet, amount and salt for a send, or the full input note for a claim. After a payment it keeps the whole note in the account history. With local proving the browser worker generates the proof. With remote proving the configured service receives the transaction witness. [Guardian proposal builders](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2134-L2256) · [Miden remote prover](https://github.com/0xMiden/miden-client/blob/v0.17.5/crates/rust-client/src/remote_prover/tx_prover.rs)
- **Miden RPC.** Chain sync queries use tracked account IDs, note tags and nullifier prefixes. For a new send, the SDK exports the private file from the reviewed output locally. Exporting an earlier Guardian draft can query its output note ID. Recipient import looks up that ID. A claim can request an input note's ID if its proof is missing. The portable file stays with the recipient's client during import. `isPrivateNoteClaimed` sends a 16-bit prefix of the sent note's nullifier, a hint that can help the node connect the payment with its claim. [Chain sync](https://github.com/0xMiden/miden-client/blob/v0.17.5/crates/rust-client/src/sync/mod.rs#L5-L15) · [P2ID construction](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/transaction/p2id.ts) · [Claim proof lookup](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/transaction/noteAuthentication.ts)
- **Submission and chain visibility.** The node receives the proven transaction and transaction inputs sealed to the validator set. Validators can decrypt those inputs. The transaction identifies the executing account. Private output IDs and metadata, including sender and tag, and spent-note nullifiers are visible on chain. [Miden submission](https://github.com/0xMiden/miden-client/blob/v0.17.5/crates/rust-client/src/transaction/mod.rs#L805-L848)
- **Note Transport.** Your app decides whether to use it. `deliverPrivateNote` gives the whole note to Miden's relay, which stores it without encryption, for 30 days by default. Anyone can request it there and read the asset, amount, sender and recipient. Only the recipient can claim it. [Relay API](https://github.com/0xMiden/node/blob/cb8b4612279487322290fab551d8692fc9030090/bin/note-transport/README.md) · [Open request for encryption](https://github.com/0xMiden/node/issues/3047)

```ts
const review = await sender.prepareSend({
  to: recipientMidenAddress,
  amount: 1_000_000n,
  visibility: 'private',
  confirmDisclosure: (info, signal) => showPrivatePaymentConsent(info, signal),
})
if (await confirmWithUser(review)) await sender.authorize(review.id)
else sender.cancelReview(review.id)
```

The private review includes its original `noteId`, recipient, amount and fee. The recipient needs the note itself to claim. Once the payment confirms, deliver the note through Note Transport or as a file. Both calls take the `nonce` from the saved operation handle and the `noteId` from the review. A device that saved nothing finds both in [`getHistory()`](./account.md#read-account-history), as the `nonce` of an entry and the `noteId` in its `outputNotes`. Neither call opens a wallet prompt.

With Note Transport, the recipient's wallet finds the note the next time it syncs. It has to use the same service. Show the user what the service exposes before this call.

```ts
const delivered = await sender.deliverPrivateNote({ nonce, noteId })
```

The result is `false` until Guardian and Miden confirm the payment. `true` means that the service has the note. It does not mean that the recipient has [claimed it](#see-whether-a-private-payment-was-claimed). After an error or an abort the note may already be there. Call it again with the same values, since the service keeps one copy.

With a file, the note never reaches Note Transport. Check first that the recipient's wallet can open one.

```ts
const file = await sender.getPrivateNoteFile({ nonce, noteId })
if (file) ui.offerNoteDownload(file.bytes, file.noteId)
```

The result is `null` until Guardian confirms the payment. The SDK rebuilds the file from the signed payment and recomputes its note ID. To check that the payment is on chain, use `getPrivateSendReceipt`.

Guardian can be unavailable. By default it also [drops a payment](https://github.com/OpenZeppelin/guardian/blob/v0.22.0/crates/server/src/builder/canonicalization.rs#L180) that it cannot confirm within about a day. If its record holds only a commitment to the note, both calls throw. To have your own copy for these cases, pass `saveNoteFile: (file, signal) => protectedOutbox.save(file, signal)` to `prepareSend`. Implement it with durable storage chosen by the user. Key each file by `proposalId` and `noteId` and resolve after persistence succeeds. The SDK waits for it before the wallet signs, and a rejected or canceled save prevents the signature. Retrying authorization on the same open review supplies a fresh copy of the original bytes. A saved file can exist for an unsubmitted or expired proposal. Check the original payment's status before preparing another. [Guardian note-file export](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2620-L2682)

Send the file's bytes and `noteId` through the recipient's chosen confidential channel. The demo's JSON file carries `{ version: 1, noteId, faucetId, bytes }`, with `bytes` encoded as Base64. Earlier native files omit `faucetId`. The recipient confirms the expected issuer before importing and keeps a protected copy to import it on another device.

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

## Read the private note inbox

Call `getPrivateNoteInbox` with the original session when the recipient opens the inbox. This explicit read syncs Note Transport and the chain, then returns authenticated, unspent private P2ID payments for that account in its local store. It includes notes with one to sixteen distinct fungible issuers and notes with one standard NFT without transfer callbacks. It skips mixed or unsupported assets. The read covers every supported issuer, independently of `noteFaucets`. Account snapshots and watchers continue to list single-issuer fungible payments and never contain note bytes.

Each `PrivateInboxNote` contains a fresh copy of the complete private note. Keep `noteBytes` out of logs, URLs and analytics. Compare the ID, sender and amounts or NFT with independent payment instructions. The example uses an order supplied by the recipient's app. The user must still approve the disclosure and the actual claim.

```ts
import { getPrivateNoteInbox } from '@gotty/miden'

const notes = await getPrivateNoteInbox(session, { signal: screen.signal })
const item = notes.find(entry => entry.noteId === order.noteId && entry.senderId === order.senderId)
if (item) {
  const input = { noteId: item.noteId, noteBytes: item.noteBytes, signal: screen.signal }
  const review = item.kind === 'fungible'
    ? await session.preparePrivateFungibleClaim({
        ...input, expectedAssets: order.assets,
        confirmDisclosure: (details, signal) => ui.confirmClaimDisclosure(details, signal),
      })
    : await session.preparePrivateNonFungibleClaim({
        ...input, expectedAsset: order.asset,
        confirmDisclosure: (details, signal) => ui.confirmClaimDisclosure(details, signal),
      })
  if (await ui.confirmClaim(review)) await session.authorize(review.id, screen.signal)
  else session.cancelReview(review.id)
}
```

The claim checks the current proof and spend status after consent. If the note is missing on another device or the relay no longer has it, use the sender's saved file and original ID over a confidential channel. For multiple issuers or an NFT, pass those bytes directly to the corresponding claim method above. `importPrivateNote` handles a single fungible issuer.

## See whether a private payment was claimed

Only the recipient can claim a P2ID note, so its spent nullifier shows that the recipient has the payment. The sender can look for it from any device, whether the note went through Note Transport or as a file. The call takes the same `nonce` and `noteId` and opens no wallet prompt.

```ts
const claimed = await sender.isPrivateNoteClaimed({ nonce, noteId })
```

`true` is final, so save it and stop asking. `false` means that no claim was found yet, or that Guardian has no confirmed record of the payment. Never treat it as a reason to pay again. The call throws if a service cannot answer or if Guardian holds only a commitment to the note. Each call reads the payment from Guardian, which limits requests, so check a few payments at a time, when the user opens or refreshes them.

## Send one private note with several fungible assets

With Gotty 0.18 or later, a wallet host can fund one private P2ID note for one recipient on the selected Miden network. Pass one to sixteen distinct fungible issuers and a positive `bigint` amount in each issuer’s base units. Hex and testnet Bech32 addresses can identify the same issuer. The host can use this API with the selected Reown, Privy or Dynamic wallet. The official Miden React adapter at 0.19.0 represents a send with one issuer and one amount. [Miden send transaction](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts#L6-L35)

Connect the session with a durable `onOperationUpdate` handler. Save newer handles by sender and proposal, retaining the transaction ID and expiry across retries and concurrent tabs. In the example below, `transfers` is the wallet host’s private store. Its promises resolve when storage has committed. `saveNoteFile` is optional. The SDK calls it during authorization, before requesting a spend signature. A storage error stops the operation at that checkpoint. With this copy, another device can reopen a payment that was signed and never submitted. [Operation updates](./recovery.md#recover-an-operation-after-a-reload) · [Example sender store](https://github.com/0xrouss-miden/gotty/blob/main/examples/shared/fungibleSendBackup.ts)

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

The private sender backup holds the operation handle and original `{ proposalId, noteId, senderId, recipientId, assets, bytes }`. For a portable JSON backup encode each amount as a decimal string and the bytes as Base64, then restore them as `bigint` and `Uint8Array`. Keep that backup under the sender’s control. A fresh device needs the same signing account and Guardian. Once the payment confirms, it can get `file` from [`getPrivateNoteFile`](#deliver-a-private-payment). Until then it needs this backup.

When the sender chooses to check the backup, reuse the matching open Miden session. On a new device, connect the selected EVM wallet with the host's original network and Guardian configuration and the backup's `operation.accountId`. This selects the sending account even when the wallet controls several. If a different account is open, let the user select the sender. [Account selection](./wallet.md#recover-or-choose-an-account)

Check the original operation and its private funding receipt first. When the handle includes `txId`, retain that ID and `txExpiresAt` and check the same transaction again if inclusion is pending. A confirmed proposal can still be waiting for verified funding. To reopen a published, unexecuted approval, use its original handle with `approvalExpiresAt` and no `txId`. The SDK verifies that approval against the original note. Continuing the restored review can prove and submit the original funding transaction with the recorded EVM signature.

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
  const canCheckApproval = !operation.txId && operation.approvalExpiresAt !== undefined &&
    (status.status === 'pending' || status.status === 'unknown')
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

If the original open session raises `ApprovalPublicationError` after signing, its explicit resume action can call `resumeSignedApproval(review.id, signal)` to publish that same signature. A fresh session can recover a signature that reached Guardian. The sender backup contains the note and operation handle, and the original session holds any signature that still needs publication. [Interrupted approvals](./recovery.md#recover-an-operation-after-a-reload)

For delivery, check the funding receipt against the **same original file** or the one from `getPrivateNoteFile`. A confirmed proposal alone can lack a verified transaction or block. Hold the recipient download until `getPrivateSendReceipt` returns the funding transaction, block and matching note ID. Ask the user to confirm the intended recipient and explicitly deliver the original bytes through the recipient’s chosen private channel.

```ts
import { toMidenAccountId } from '@gotty/miden/dapp'

const { operation, file } = await transfers.readSelectedBackup()
const status = await session.getOperationStatus(operation)
if (status.status === 'confirmed') {
  const receipt = await session.getPrivateSendReceipt({ operation, file, signal: screen.signal })
  if (receipt?.noteId === file.noteId &&
      toMidenAccountId(confirmedRecipient, session.network) === file.recipientId) {
    ui.offerNoteDownload(file.bytes, receipt)
  }
}
```

Give the recipient the canonical note ID and its expected issuers and gross amounts along with the note file. They can verify and claim the entire note in one review. [Claim the note](#claim-one-private-note-with-several-fungible-assets) · [Run both wallets](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#send-and-deliver-one-private-note-with-several-currencies)

## Send one private non-fungible asset

In Gotty 0.20.0, a wallet host can send one owned piece to an account on the selected Miden network. Read the selected sender's refreshed `account.assets`, let the user choose a non-fungible entry, and retain its issuer, full vault key and full value. A name or display label can identify several pieces across collections. The sender needs testnet USDCx for the fee. This API supports standard P2ID transfers from issuers with transfer callbacks disabled. [Runnable Reown and Privy hosts](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#send-one-private-non-fungible-asset)

Use the host's private store for the operation handle and, if you pass `saveNoteFile`, the original note file. In this example `selected` is the inventory row the user chose, `recipient` is the intended Miden address, and `screen.signal` expires when the user leaves the screen or changes wallet. The app opens the session with a durable `onOperationUpdate` handler to record later transaction IDs and deadlines. [Set up operation storage](./recovery.md#recover-an-operation-after-a-reload)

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

Show the sender, recipient, piece, fee and fee issuer before authorizing. Guardian receives the private note and signed summary. The RPC receives sync queries and the proven transaction. In remote mode the prover receives the witness. The SDK checks current ownership and the signed vault debit. It waits for your storage callbacks before requesting a spending signature. The recipient pays a separate fee when claiming. [Private note disclosure](#deliver-a-private-payment)

On the original device or another device signed in with the same EVM account, load the sender's saved `{ operation, file }` and call `session.getPrivateSendReceipt({ operation, file, signal })`. If you kept no file, get it from [`getPrivateNoteFile`](#deliver-a-private-payment) once the payment confirms. A receipt links the exact piece and output to the sender's canonical transaction and block. Release the original note and its ID to the intended recipient after this succeeds. Give the recipient the expected issuer, vault key and value through their order so they can compare these terms during the claim. Keep the sender's portable backup private. [Recipient API](#claim-one-private-non-fungible-asset)

If the receipt is pending, follow the saved operation. With the saved file, the original approval expiry and no transaction ID, the user can choose `session.restoreSignedPrivateNonFungibleSend({ operation, file, confirmDisclosure, signal })`. Review it again before `authorize`. This path verifies the signature already recorded by Guardian and reconstructs the original note. A transaction ID belongs to the existing submission and should be tracked to confirmation. A fresh call to `preparePrivateNonFungibleSend` creates a new note. [Recover a private funding approval](#send-one-private-note-with-several-fungible-assets)

## Claim one private note with several fungible assets

Use `session.preparePrivateFungibleClaim` when a wallet host expects one private payment or refund in more than one currency. Supply the original note ID, its unmodified `Note.serialize()` or `.miden` bytes, and the complete list of issuers and amounts from the order. The SDK accepts one to sixteen distinct fungible issuers in integer base units. A Bech32 testnet address and its hex ID identify the same issuer. The Miden React adapter at 0.19.0 represents a consume request with one issuer and one amount. Apps that own the wallet UI can call this method on their Gotty session. [Miden note assets](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/note/assets.rs#L17-L60) · [Miden consume request](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/base/transaction.ts#L36-L62)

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

The first prompt shows the complete credits, destination and services. The SDK checks the P2ID script, recipient and exact assets on the device before this prompt. With consent, it looks up the note ID, verifies the block inclusion path and checks its nullifier. The resulting review includes the authenticated creator (`senderId`), the recipient (`recipientId`) and each gross credit in `assets`, in the original note order. The spend approval identifies the locally reproduced transaction summary. Guardian receives the complete input note with that approval. Validators receive the transaction inputs. Remote proving also sends the witness to the prover. [Service disclosure and lookup](./checkout.md#claim-a-private-payout-supplied-by-an-app)

Show the network fee once, with its `feeFaucetId`. For a payment of 1,000 USDCx base units and 1 unit of another token with a fee of 126 USDCx base units, the balance changes are +874 and +1. A credit equal to the fee has zero net change. A smaller native credit uses part of the account’s existing native balance. When the note carries only other currencies, show the full native fee as a separate debit. Resolve display decimals by issuer. [Displaying other fungible tokens](./payments.md#transfer-another-fungible-token)

Save the latest operation handle through `onOperationUpdate`, including the transaction ID before broadcast. A second device can open the same account and pass that handle to `getOperationStatus` to verify its receipt. Preparing a fresh review also requires the original note and its order terms. A spent nullifier establishes that the note was consumed. The original operation handle ties a confirmed receipt to the specific claim. [Recover a saved operation](./recovery.md#recover-an-operation-after-a-reload) · [Concurrent sessions](./wallet.md#use-the-same-account-on-two-devices) · [Try it with Reown or Privy](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#claim-one-private-note-with-several-currencies)

If publishing a signed approval returns `ApprovalPublicationError`, the same open session can call `resumeSignedApproval(review.id, signal)` to deliver the retained approval. For a previously published claim, set `reusePendingProposal: true` only when intentionally recovering that note. This method checks the Guardian v2 proposal against the authenticated serialized note before importing it, including when the supplied original is an Expected file. The single-issuer `preparePrivateClaim` API can still open older proposals. [Interrupted approvals and receipts](./recovery.md#recover-an-operation-after-a-reload)

## Claim one private non-fungible asset

Use `session.preparePrivateNonFungibleClaim` to receive one piece from a standard private pay-to-ID note. The delivery supplies the original note ID and its serialized note or `.miden` file (up to 64 KiB). Take the expected issuer, vault key and value from the order the user accepted. Both words are complete 32-byte hex strings. Two pieces can share the same visible label, and a different value can occupy the same vault key. [Miden asset identity](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/asset/vault/asset_id.rs#L309-L350) · [Runnable Reown and Privy example](https://github.com/0xrouss-miden/gotty/blob/main/examples/README.md#claim-one-private-non-fungible-asset)

```ts
import { toMidenAccountId } from '@gotty/miden/dapp'

const expectedSender = toMidenAccountId(order.sellerMidenAddress, session.network)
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

Save the operation handle with the order through `onOperationUpdate`, retaining the transaction ID as soon as the SDK supplies it. Another device can open the same account and query `getOperationStatus(handle)` for that claim. Keep the original file and order if you need to prepare again. With `reusePendingProposal: true`, the SDK looks for a matching Guardian v2 proposal containing the original note. An empty listing can produce a fresh local review. When resuming a saved order, compare `review.id` with `handle.proposalId` and cancel a different review. An incompatible stored recipe for this exact input can reject. If the saved handle already includes a transaction ID, track it with `getOperationStatus`. If publication of a signed approval is interrupted in this session, `resumeSignedApproval(review.id, signal)` uses its retained signature. [Recover a saved operation](./recovery.md#recover-an-operation-after-a-reload) · [Concurrent sessions](./wallet.md#use-the-same-account-on-two-devices)
