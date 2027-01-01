# Gotty SDK changes

## Unreleased

- Added [explicit Testnet and Mainnet profiles](./sdk/guides/networks.md), public network checks and issuer-specific amount precision. Testnet stays the default. Existing v1 records keep their original interpretation.
- Bound creation, recovery, approvals, note records, receipts, checkout journals and Wallet Adapter permissions to the selected deployment. For Mainnet select it at every boundary and store the genesis with the invoice. Custom Guardians require a trusted signing commitment.
- A fresh review that encounters an RPC or Guardian outage before the spending prompt reports `ReviewPreflightError` with `review_service_unavailable` and the unsigned proposal ID. A lost approval remains recoverable through a temporary outage.
- Added `RpcUnavailableError` for opening checks. Status reads keep a payment unresolved during a temporary service outage. Before submission or an explicit resend, the SDK rechecks the deployment and proof lifetime after the last order read.
- Added Guardian rotation with consent, two protected backups, chain-only reconciliation and local recovery of unspent notes. Resolve outstanding recallable payments first and retain the latest backup on every device. [Recovery and interruption cases](./sdk/guides/networks.md#recover-after-an-interruption)
- The retained dev.12 archive predates these changes. The development build has no production approval for Mainnet funds.

## 0.24.0-dev.12

- Install the [first-payment trial](./trials/first-payment/README.md) from the verified Guardian 0.22 candidate. The ZIP now includes the matching SDK archive, checksum and read-only order example.
- Check the WalletConnect signing grant on the active network before handing a prompt to the wallet.
- Check `unsignedProposalId` on `ReviewCanceledError`, `ReviewExpiredError` and `ReviewPreflightError`. A claim UI can release a matching unsigned reservation after cancellation, expiry or a failed block or wallet check before signing.
- Keep a reservation after a custom signer forwards a fallback wallet’s refusal. A Dynamic provider replacement now ends sessions tied to the previous provider, even if the account address is unchanged.
- Keep a signed approval available for recovery if publication is interrupted. A new checkout respects an open wallet review. Local proving checks the worker and its WebAssembly runtime before a spending signature.
- Recheck the full inclusion window before expiry. Proof retries check the original input again. Checkout and wallet reads agree on the transaction ID, block and approval window. The [recovery guide](./sdk/guides/recovery.md) explains how to handle a verified refusal and an uncertain publication.
- Reconnect to the selected account. Report incomplete note recovery and temporarily unavailable history alongside balances. Read delivered private payments with several currencies or a non-fungible asset from the private inbox.
- The [checkout guide](./sdk/guides/checkout.md) covers journal wiring, request IDs and local preparation errors. The [React example](./sdk/guides/react.md) checks the saved invoice through to inclusion. Reown and Privy retain the original transfer or claim after reload.

## 0.24.0-dev.11

- See whether a private payment was claimed with [`isPrivateNoteClaimed`](./sdk/guides/private-notes.md#see-whether-a-private-payment-was-claimed). The sender can ask from any device, with the nonce and the note ID from the account history. Miden's node receives a prefix of the note's nullifier.

## 0.24.0-dev.10

- Deliver a confirmed private payment with [`deliverPrivateNote`](./sdk/guides/private-notes.md#deliver-a-private-payment). It sends the note to Miden's Note Transport, which stores it without encryption. A recipient's wallet that uses the same service can find the note the next time it syncs. The SDK sends no note there unless your app makes this call.

## 0.24.0-dev.9

- Get the note file of a confirmed private payment back from Guardian with [`getPrivateNoteFile`](./sdk/guides/private-notes.md#deliver-a-private-payment). It takes the nonce and the note ID from the account history, so it also works on a device that saved nothing.
- Leave out `saveNoteFile` to send a private payment without saving its file first. Earlier builds required a copy before the wallet could sign. Hosts that pass `saveNoteFile` keep the same behavior.

## 0.24.0-dev.8

- Show an account before the search for its earlier payments ends. Miden lists public notes by a short tag that accounts share, and some tags are very busy. On testnet, an account whose tag has about 63,000 notes sent to others took about a minute to open. In the same check it now takes about 4 seconds, and the search finishes in the background. Until then, [`recoveryIncomplete`](./sdk/guides/wallet.md#recover-or-choose-an-account) is true in each snapshot. A search that fails continues at the next refresh. The SDK no longer falls back to the previous scan.
- Remember how far that search got. With [`reconnect`](./sdk/guides/wallet.md#reconnect-in-the-same-browser), the next login continues from there. The same account then opened in about 1.5 seconds.

## 0.24.0-dev.7

- Open an existing account faster. A connection now imports only the public notes the account can still claim. Earlier builds also imported every spent note, one at a time, so each login took longer as the account received payments. In a read-only testnet check in Chrome, this step went from about 9 seconds to under 1 for an account with 64 public notes, two of them unclaimed. If the short read fails, the SDK falls back to the previous scan.

## 0.24.0-dev.6

- Delete the [private session data](./sdk/guides/wallet.md#private-data-in-the-browser) that a reload, a crash or a closed tab leaves in the browser. The next connection on the same origin removes it in the background and keeps sessions open in other tabs. Databases left by earlier builds stay until the user clears the site data. A user who leaves the page and comes back with the Back button may need to reconnect.
- Reject amounts such as `1,000` in `parseAmount`. Earlier builds read this text as one. Grouped text with a decimal point, such as `1,250.75`, now works.
- Throw [`InsufficientBalanceError`](./sdk/guides/payments.md#send-usdcx-and-claim-notes) when the balance cannot cover a payment, claim or swap. Its `reason` separates the asset from the fee. It extends `PilotError`. A missing fee reached the app as Miden’s raw execution error in earlier builds.

## 0.24.0-dev.5

- Opt in to [faster reconnection](./sdk/guides/wallet.md#reconnect-in-the-same-browser) after host sign-in. A known wallet can open its verified Miden account with one new Guardian grant or resume an active grant on reload. Spending still requires a separate approval.

## 0.24.0-dev.4

- Connect to stable Guardian 0.22.x testnet servers with v2 sessions. Gotty still executes transactions locally and supports Guardian 0.20.x and 0.21.x.
- Pass the reviewed transaction summary, account and Guardian endpoint to signers that implement `signProposal`. EVM wallets keep their existing EIP-712 flow.
- Update both OpenZeppelin clients to 0.22.0 and Miden JS to 0.19.2. Apps that pin these dependencies should [align their versions](./sdk/guides/wallet.md#upgrade-from-dev3).

## 0.24.0-dev.3

- Recover a public USDCx order in another browser using the durable payment guide and the app’s stored operation. The SQLite example keeps one reservation through a server restart.
- Keep the Miden client’s original methods during note preparation. Route Guardian maintenance requests through the same compatibility adapter as payment approvals.
- Verify the nine package entry points against dev.1, including generic wallet modes, overloads and exact optional inputs. CI covers Node 22, 24 and 26, Vite and Next.js.
- Prepare a private candidate with a versioned package, checksum, verification record and wallet checklist.

## 0.24.0-dev.2

- Reorganize the SDK by responsibility while preserving the public imports and version 1 operation records.
- Protect payment and recovery callbacks across asynchronous wallet prompts. See the [dev.2 checks](./examples/VERIFICATION.md#development-build-0240-dev2).
