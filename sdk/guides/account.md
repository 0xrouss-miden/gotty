# Balances, notes and history

[SDK quickstart](../README.md)

Use [the selected network and issuer](./networks.md#amounts-and-saved-data) for all balance formatting. Keep the integer amount in base units for unlisted assets.

- [Read the account's fungible balances](#read-the-accounts-fungible-balances)
- [Watch an account](#watch-an-account)
- [Read account history](#read-account-history)

## Read the account's fungible balances

Inside your wallet host, call `session.getFungibleBalances({ signal })` to read the selected account's fungible vault. Each entry has a Bech32 `faucetId` for the selected network and an integer `amount` in base units as a decimal string. Use `BigInt(amount)` for arithmetic and the faucet ID to identify a currency. A payment received as a note enters the vault when the account claims it. [Account and note state](#watch-an-account)

```ts
import { formatAmount, getMidenAsset } from '@gotty/miden'
import { toMidenAccountId } from '@gotty/miden/dapp'

const balances = await session.getFungibleBalances({ signal: panelLifetime.signal })
for (const { faucetId, amount } of balances) {
  const issuer = toMidenAccountId(faucetId, session.network)
  const asset = getMidenAsset(session.network, issuer)
  const units = BigInt(amount)
  const display = asset
    ? formatAmount(units, asset.decimals) + ' ' + asset.symbol
    : units + (units === 1n ? ' base unit' : ' base units')
  showBalance(issuer, display)
}
```

The official adapter uses a Bech32 address with the BasicWallet routing suffix for each faucet. The wallet session's `tokenId` is hex. Normalize IDs when matching your token registry. `formatAmount` and `parseAmount` default to six decimals, the precision of USDCx on both networks. Use the issuer's own scale for other assets, or show their integer base units if you do not know it.

The read checks the selected account with Guardian and the selected network's RPC. When another device has advanced the account, it verifies the newer state in memory. If the wallet and the services disagree, the promise rejects. A successful empty array means the account holds no fungibles. For a separate app, the wallet host can ask the user before sharing these balances. [Share balances with a Miden dapp](./react.md#share-fungible-balances-with-usewallet)

After a payment, `getFungibleBalances()` can return `account_busy` until the session reconciles the transaction. Call `session.refresh()` or [check the original operation](./recovery.md#recover-an-operation-after-a-reload) and retry the balance read once the account is ready. If another device advances the account during preparation, `account_state_changed` means the app should refresh and show the updated terms for review.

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

Listeners on one session share a single sync. The default `intervalMs` is 10,000. The shortest active interval determines the delay between reads, and each listener receives every completed sample. Calling `session.refresh()` also publishes its sample and resets that delay. A foreground transaction takes priority after the account read already in progress. It rejects queued reads and new reads on the same session with `AccountConflictError` (`account_busy`). Retry them after the foreground call settles. Polling resumes automatically. If a scoped preparation is canceled while the native client is still working, both explicit queries and manual refreshes wait until it releases the store. A new foreground action still rejects with `account_busy` during cleanup.

The SDK delivers `onProgress`, `onSnapshot` and `onError` without waiting for them. If a listener throws or rejects, the SDK reports it to the host and preserves the operation result. Use an abort signal for cancellation and [`onOperationUpdate`](./recovery.md#recover-an-operation-after-a-reload) for required saves.

The watcher uses the existing Guardian grant. A transient read failure reaches `onError` and the next interval retries. Grant loss reports `GuardianSessionEndedError` once and ends the watch. Reconnect from a user action. Unsubscribing, aborting the watch signal, closing the session or changing the host wallet stops delivery, including outstanding samples. If the [browser ends the session](./wallet.md#private-data-in-the-browser), the watch stops without calling `onError`. [Listen to `session.signal`](./wallet.md#use-the-same-account-on-two-devices) to offer a reconnection. Keep any last snapshot scoped to the selected wallet and Miden account.

`refresh()` and `onSnapshot` return the same `AccountSnapshot` shape. Each caller and subscriber gets its own copy, including the nested notes, assets and history.

| Field | Meaning |
| --- | --- |
| `account.id`, `account.address` | Account ID in hex and address in Bech32 for the selected network. |
| `account.nonce`, `account.commitment` | Nonce as a `bigint` and commitment of the synchronized local Miden account. |
| `guardian.nonce`, `guardian.commitment` | Nonce as a `number` and commitment of Guardian's canonical state at the time of the read. |
| `guardianSessionExpiresAt` | When available, the grant expiry in Unix seconds. Multiply by 1,000 to compare with `Date.now()`. Guardian can end a grant shortly before expiry. Continue listening to `session.signal`. |
| `syncHeight` | Miden block height used by this chain and note sync. |
| `account.assets` | Each fungible entry includes its `issuerId` and a `bigint` `amount` in that issuer's base units. Each non-fungible entry includes its `issuerId`, complete `vaultKey` and complete four-element `value` word, both encoded as hex. Use both words to identify an NFT. The vault supplies no ordering, symbols or decimal metadata. |
| `balance`, `notes` | Configured native fee-asset balance and claimable native payment notes. With `midenTestnet`, amounts use USDCx base units. |
| `fungibleNotes` | Present when the app supplies `noteFaucets` on connection. Each single-fungible payment includes the issuing `faucetId` and its `amount` in base units. |
| `pending`, `history`, `receipt` | Account availability, recent Guardian history and the current session's latest confirmed transaction receipt, when present. |
| `historyUnavailable` | When true, a temporary history failure left `history` empty. Show the synchronized balance and mark history unavailable. Retry with `getHistory()` or the next refresh. |
| `recoveryIncomplete`, `recoveryError` | While earlier payments are still being restored, `recoveryIncomplete` is true. An optional error distinguishes notes omitted by the node (`missing_notes`), a failed lookup (`search_failed`) and a failed local import (`import_failed`). Later refreshes retry that work. |
| `retryProof`, `retrySubmission` | Whether the open session can retry proving, or can resend a previously proven transaction once. When present, `retrySubmission` identifies the transaction and the block at which its proof expires. |

## Read account history

`session.getHistory()` returns canonical transactions from Guardian, newest first. The default page contains up to 50 entries. For a “Load more” button, keep the opaque cursor returned by the previous page. Page sizes range from 1 to 500. For a private payment you sent, the entry holds what you need to [deliver its note](./private-notes.md#deliver-a-private-payment) and to [see whether it was claimed](./private-notes.md#see-whether-a-private-payment-was-claimed). [Guardian history API](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/guardian-client/src/types.ts)

```ts
const first = await session.getHistory({ limit: 20 })
showHistory(first.entries)
if (first.nextCursor) {
  const next = await session.getHistory({ limit: 20, cursor: first.nextCursor })
  appendHistory(next.entries)
}
```
