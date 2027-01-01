# Choose a network and change Guardian

[SDK quickstart](../README.md) · [Payment recovery](./recovery.md) · [Dapp permissions](./checkout.md)

This development tree adds an explicit Mainnet option for integration checks. **Testnet remains the default and the supported public pilot.** The retained dev.12 archive predates this API. Keep Mainnet fund movement disabled in the host until its operators, recovery procedure, funded verification and independent production review are approved. A successful public probe alone cannot establish readiness.

## Select the deployment in the host

Choose the network before asking the user to connect. The host owns the selection, the wallet, the lifetime and the consent UI. Never take service URLs, key commitments or the selected chain from a dapp, an invoice or a backup. Switching networks means closing the existing session, disconnecting the frame and adapter, and starting again with a fresh signal. Keep the network name visible through review, receipt and recovery.

```ts
import {
  checkMidenNetwork, connectMiden, getMidenAsset, midenMainnet, midenTestnet,
  type EvmWallet,
} from '@gotty/miden'

export async function inspectMainnet(signal: AbortSignal) {
  // Public metadata and chain sync only. No account lookup or wallet prompt.
  const verified = await checkMidenNetwork(midenMainnet, signal)
  return getMidenAsset(verified.network, verified.tokenId)
}

export function openSelected(wallet: EvmWallet, signal: AbortSignal, selection: 'testnet' | 'mainnet') {
  if (selection !== 'testnet' && selection !== 'mainnet') throw new Error('Choose a network.')
  const network = selection === 'mainnet' ? midenMainnet : midenTestnet
  return connectMiden({ wallet, signal, network, proving: 'local' })
}
```

Local proving requires a browser worker. The SDK's default remains remote proving. [Review who sees the witness](./wallet.md#generate-the-transaction-proof-on-the-users-device) before enabling it. Public probes contact the RPC and Guardian, which can observe IP addresses and request times. The probe checks neither prover capacity nor delivery of a particular note.

| Deployment | Account prefix | Guardian environment | Pinned default Guardian | Fee issuer and precision |
| --- | --- | --- | --- | --- |
| Testnet | `mtst1` | `testnet` | OpenZeppelin | `0x4cbdcaffe75f0a317482224dae6436` · USDCx, 6 decimals |
| Mainnet | `mm1` | `cedar` | LambdaClass | `0xe69e6ca6e39df1b10c1e5399399feb` · USDCx, 6 decimals |

The exported profiles pin genesis and the Guardian signing commitment. The Mainnet profile uses the current Cedar deployment and the browser-accessible LambdaClass endpoint. Confirm the operator and key independently before onboarding. A reset or change of genesis needs new pins and a separate migration. A network label or chain height cannot authorize that change.

The SDK checks RPC health, negotiated block zero and the synced protocol fee issuer. It checks Guardian status, supported version, v2 sessions, environment and signing commitment, including the ECDSA public key. It checks service identity again at sensitive operations. These checks detect configuration mistakes and disagreeing responses. A host must still trust the endpoints it pins. Do not send credentials in URLs. Use HTTPS. Only Testnet permits HTTP on loopback.

For a custom Guardian supply both `guardianUrl` and an independently trusted `guardianCommitment`. Never learn the pin from the same first request it is meant to check. Testnet-only legacy configurations may omit the network name, genesis and default Guardian pin. A custom Testnet node can specify its fee issuer in hex or Testnet address form if the synced protocol agrees. Supply verified `tokenDecimals` for any unlisted custom issuer. Legacy custom configurations without a precision keep the six-decimal default. The Mainnet fee issuer is fixed. An outage never changes the chosen network or operator.

## Service access and outages

Decide who operates each endpoint and who can approve a replacement before onboarding. Recheck browser access, API compatibility and independently confirmed pins on each upgrade. Public status checks alone cannot confirm that an operator will accept a particular private account.

| Service | Information shared during use | When the service is unavailable |
| --- | --- | --- |
| RPC | Synced accounts, note queries, transaction lookups and submitted proofs. These reads can link activity. | Keep the original account and transaction. Reconcile on the same deployment once available. |
| Guardian | Owner and account commitments, private state, proposals and note details for approved operations. | Keep unresolved orders. Resume an uncertain approval only in the same session. Wait for the old queue before starting a switch. |
| Remote prover | The transaction witness, including for a Guardian change. Local proving uses a browser worker. | Keep the original execution. Retry a payment only if the session offers it. Never silently change provers. |
| Note Transport | Delivery can store a private note in plaintext. | Keep the original file. Delivery and consumption are separate checks. An incomplete sync stops rotation. |
| Host or dapp | The host controls protected backups. A dapp sees the shared address and information authorized by the granted permissions. | Revoke the grant, reconcile the original order and request fresh consent on reconnect. |

Review the [private payment disclosures](./private-notes.md) and [frame permissions](./checkout.md) with the user. Local proving still uses Guardian and RPC. Switching operators does not erase the previous operator's records.

## Amounts and saved data

- Use the selected network's address. A hex ID alone has no chain prefix. Bind it to the verified session and invoice. Normalize with `toMidenAccountId(address, network)` from `@gotty/miden/dapp` or keep the Testnet-only `toTestnetAccountId`.
- Look up `getMidenAsset(session.network, faucetId)` by issuer. For a known fungible asset pass its `decimals` to `parseAmount(text, decimals)` and `formatAmount(units, decimals)`. The six-decimal default is for USDCx. An unknown issuer has no inferred ticker or precision. Show its full ID and integer base units. The SDK accepts 0 through 12 decimals.
- New Mainnet accounts use a separate creation seed bound to genesis. The same EVM wallet can have accounts on both networks. Its public identity can still correlate them. A returning user should supply the original account ID or explicitly select a compatible account. An empty lookup without a requested ID can create an account. Always provide the ID for recovery.
- When checking a saved operation, a temporary Guardian or node outage returns `unknown`. Continue checking the original ID. An identity mismatch stops the read. Preserve v1 Testnet operations and the original Testnet reconnect keys. Mainnet operations and candidate checkpoints use v2 plus genesis. Mainnet private note records, swap files, receipts and outputs also carry deployment fields. Keep their full envelopes. Raw native note bytes, addresses and IDs alone never establish provenance. Keep any raw export with its original deployment and trusted order metadata.
- Namespace durable storage by user, network and genesis, account, Guardian commitment, and original order or proposal. Use `parseOperationHandle(value, session.id, session.network)`. Omitting the network reads only Testnet. [The single-tab example](./first-payment.ts) takes the network as its fourth argument. [The durable example](./durable-payment.ts) requires both the selected option and a matching Mainnet invoice with genesis.
- The host and iframe must each choose `network: 'mainnet'` in `attachPaymentFrame` and `connectPaymentHost`. Pass the same option to `GottyWalletAdapter` and select Mainnet at connect. The original protocol is Testnet only. Mainnet binds all frames, ports and disconnects to genesis. Limit the origin and grant only requested capabilities. Include the supplied network scope when reserving request IDs and looking up invoices. Mainnet invoices must contain it. Never reuse consent across deployments.

## Change Guardian

The current flow supports an already deployed private account with one ECDSA owner. The old Guardian must be reachable and clear of unresolved proposals and queued changes. Complete outstanding deliveries, check pending operations and keep private copies of sent files and SWAP returns first. **Resolve outstanding recallable payments before changing Guardian.** The new session cannot use `prepareRecall` with an earlier Guardian's funding record. A recipient may still claim the payment. Show this limitation from `review.canRecallPreviousPayments` before the user consents. Keep other devices idle until reconciliation. The switch preserves the account ID, policy apart from the new Guardian, vault less the network fee, and recoverable local input notes, including expected notes. It cannot discover a private payment that was never delivered or backed up. History and previously sent files remain with the old operator. Switching cannot erase earlier disclosures.

1. Choose a different endpoint and signing commitment from a trusted source. Check the target deployment. Show the previous and new operators, network, account, fee, prover, expiry, unspent note count and history limitation. Obtain explicit consent.
2. Save both private checkpoints. The first precedes the owner's signature. The second includes the resulting account, exact transaction ID and expiry before submission. The storage callback must commit the bytes durably and return a **read-back copy**. Protect both confidentiality and authenticity, bind storage to the user and deployment, reject rollback, and keep the latest phase across devices. The checksum only detects accidental changes. Never log the bytes or put them in a URL, analytics, a plain browser key or a public order row.
3. After dispatch, the original session closes even if the response is lost. Inspect the original transaction using the latest backup. Do not submit a replacement. A successful submission is still awaiting inclusion. If `cleanupFailed` is set, local data may remain on the device. Keep the transaction ID, address the storage problem and use the same inspection path.
4. After inclusion, open the exact same account using the new profile and the saved backup. The SDK asks separately before registering the private account state and owner commitment on the target. It imports the notes locally. A lost registration response requires another lookup with the same backup. Keep providing the backup on fresh stores that need these files. Back up subsequently received notes separately.

```ts
// session is the result of connectMiden. The host supplies all confirmation and protected storage functions.
const target = { guardianUrl, guardianCommitment }
const destination = { ...selectedProfile, ...target }
await checkMidenNetwork(destination, signal)
await session.switchGuardian({
  target, signal, confirmSwitch,
  async saveCheckpoint(checkpoint, active) {
    await vault.commitLatest(changeKey, checkpoint, active)
    return (await vault.readLatest(changeKey, active)).bytes
  },
})

// Also use this path after a restart. Read the host's authenticated record for the original account.
const saved = await vault.readLatest(changeKey, signal)
if (saved.phase === 'before-submission') {
  const status = await inspectGuardianSwitch({ network: destination, checkpoint: saved.bytes, signal })
  if (status.status === 'included' && status.txId === saved.txId && status.accountId === originalId) {
    const restored = await connectMiden({
      wallet, signal, network: destination, accountId: originalId, proving: 'local',
      recoverGuardianSwitch: { checkpoint: saved.bytes, confirmRegistration },
    })
    try { await showRestoredAccount(await restored.refresh()) }
    finally { await restored.close() }
  }
}
```

Import `inspectGuardianSwitch` from `@gotty/miden`. The inspection needs RPC access only. The RPC learns the account ID and block window. Neither Guardian receives the backup. A new Guardian's registration receives private account state. A remote prover sees the transaction witness if selected.

## Recover after an interruption

| Observation | Action |
| --- | --- |
| Only the before-signing copy is the latest durable record | Reopen the source account with the original profile, ID and `recoverGuardianSwitch: { restore: 'previous', checkpoint: saved.bytes }`. Keep the old copy until the notes are verified. |
| Submission reply lost, inspection pending, RPC unavailable or identities disagree | Retain the latest backup and inspect the same transaction later. Never infer expiry from elapsed time or a missing reply. |
| Inspection reports expired | The full signed window was scanned past expiry and the source commitment is unchanged. Use the same previous-account path with the latest before-submission copy. |
| Inspection reports superseded | Reconcile the other device. If the current account has the same owner and previous Guardian, use the previous-account path to recover notes only. A consumed note stays consumed. |
| Account state conflicts or a former Guardian still lists stale state | Never write an older account state. A released or older listing can be registered again only with consent and the exact on-chain post-switch state. If the service refuses it, keep the backup and resolve the listing with that operator. |
| Old Guardian unavailable before dispatch | Wait for the original service. An unavailable queue cannot establish that all pending data is safe. |
| Target unavailable after inclusion | Retain the backup and reconnect to the pinned target when available. Never fall back to account creation. |
| Prover or note transport unavailable | Keep the records. Restore service and recheck the original action. For payments, use [the existing retry and reconciliation steps](./recovery.md). A failed transport reply cannot prove that a private note was delivered. |

A later payment can advance the account on either side. The SDK always loads the live state, checks its commitment and policy and restores notes into that account. The backup never rolls back the state. If the latest checkpoint was saved before submission but the last service check failed, use the same inspection path and wait through expiry before returning to the previous account.

A private account's on-chain commitment alone cannot reconstruct private state and note files. Protect and rehearse restoring the backup before depending on this feature.
