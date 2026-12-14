# Finishing the browser SDK

**Recommendation for the next private beta · 14 December 2026**

An app should be able to add **Use Miden** beside its existing EVM login. The app supplies the selected wallet, the user reviews a payment and signs with that wallet, and Guardian co-signs and stores the account state. The user can return from a clean browser with the same key. A new Miden wallet installation would defeat the point.

Finish the browser payment path first. Give two independent teams the [same package and quickstart](./README.md). Their first confirmed payment is the adoption test. Use the first real integration to decide which additional operations deserve support.

## What works today

| Capability | Evidence and limits |
| --- | --- |
| One EVM owner plus Guardian | [Two sessions](../demo/README.md#sdk-021-with-two-active-sessions) can recover the same account without rotating signers. Apps retain their login. A new session still needs wallet approval. |
| Provider or signing callback | [Reown, Privy, Dynamic and ethers examples](../examples/README.md#tested-wallets-and-environments) exercise two inputs. Other compatible wallets can use those inputs. Certification applies only to the environments recorded. |
| Send, claim and recover | [Confirmed public recovery in 0.22](../examples/README.md#two-recoverable-usdcx-notes-on-testnet-in-0220) covered both sender and recipient outcomes. [Private transfers](./guides/private-notes.md) support standard notes and need the original file for independent delivery. |
| Device or remote proof | [0.23 on testnet](../examples/README.md#a-faucet-claim-proved-on-the-device-in-0230) recorded a locally proved claim and recovery. Remote proving remains the default. Local proving keeps the witness off the remote prover. Guardian and RPC still receive the data described in [the disclosure](./guides/wallet.md#generate-the-transaction-proof-on-the-users-device). |
| More than the first payment | [Private swaps](./guides/swaps.md), [checkout permissions](./guides/checkout.md), [React integration](./guides/react.md), [operation recovery](./guides/recovery.md) and [standard NFT transfers](../examples/README.md#a-private-non-fungible-transfer-from-privy-to-reown-in-0200) have specific supported flows. Arbitrary contract calls need separate review logic. |

The [0.23.0 archive](../README.md#reproduce-the-historical-0230-release) is the historical distribution baseline. Its Miden 0.17.8 dependency cannot sync after the testnet validator change. The [current package](./package.json) is a private development candidate. It [moves to Miden 0.19.0 and OpenZeppelin 0.21.0](./guides/wallet.md#upgrade-from-0230) for live sync. The first payment guide uses portable operation records and waits for exact inclusion. A broken progress listener cannot change a payment result. A storage callback that tries to read the reserved account gets [an explicit conflict](./guides/recovery.md#recover-an-operation-after-a-reload) instead of waiting indefinitely. The [dev.2 reorganization](../ARCHITECTURE.md) keeps the nine package entry points and version 1 operation records. Previous testnet receipts belong to their original releases. [Earlier design decisions and results in Spanish](./HISTORY.md)

## First release decision

[Check the development archive and verification results](../examples/README.md#current-private-candidate). The next decision depends on a funded send and claim with the live Guardian. Use the same candidate for all checks. Record its version, commit and SHA-256. Keep the repo private while collecting evidence.

1. **Prove the upgrade with a live payment.** [Rebuild and verify the exact archive](../README.md#develop-and-package). Open an existing account with its saved ID and compare a known balance and receipt. Run the [approval cancellation checks](../README.md#browser-regression-on-testnet). With a dedicated testnet signer, send a small public USDCx payment and claim the note from a second account. Verify both transactions by ID and block before handing the build to pilot teams.
2. **Run the two-team trial.** Give each team a pre-funded testnet signer, a recipient controlled by the team, the package and the quickstart. Use provider input for one app and typed data for the other. Start the clock when the developer opens the instructions. Each team should show its Miden address and produce a payment receipt with a matching transaction ID and block in under 30 minutes without a Gotty engineer writing their integration.
3. **Prove the user can come back.** Have the recipient claim the exact note. Check both balances including fees. Reopen from a fresh browser profile with the same EVM key. Compare the account ID, address and balance. Load the app's saved operation handle and verify the same transaction and block. Closing one device must leave the other usable.
4. **Interrupt the same order.** Decline a prompt, switch wallets, reject a storage write, lose a submission response and reload. Reconcile by order and proposal ID. Require explicit user action for an eligible retry. Treat a timeout and a proposal-only receipt as unresolved for exact inclusion. Confirm that one purchase never turns into two payments.
5. **Complete the wallet matrix.** Use physical MetaMask Mobile over WalletConnect and a Dynamic environment enforcing MFA. Test approval, refusal, delayed verification, reconnect and a confirmed payment. The [simulator run](../examples/README.md#reown-through-the-walletconnect-relay) and the [Dynamic sandbox](../demo/README.md#dynamic-setup) leave these checks open.

For each run, record time to address, time to receipt, number of prompts by purpose, proof mode, proof duration, first point of confusion and any intervention. Keep identifiers and private files out of shared logs. The earlier [pilot](../demo/README.md#testnet-evidence) saw five prompts to first confirmation in one flow. Measure each connector separately. Separate key discovery, lookup and session approval from the spending signature. Reuse the live session for reads. If onboarding dominates, investigate fewer Guardian prompts before adding more signers.

## What to build next

| Priority | Why | Evidence to finish |
| --- | --- | --- |
| 1. Native wallet and independent dapp | Existing examples can hide incompatibilities. | Round-trip a payment with a native Miden wallet such as Bread. Complete one order in an independently maintained Miden app. Record the first unsupported request, what the user saw, the receipt and recovery after a reload. |
| 2. Private recoverable USDCx | This extends the public recovery flow if users need a fallback for failed private delivery. | Back up the original private P2IDE file before signing. Deliver it confidentially. On separate notes verify a recipient claim and a sender recovery from a fresh device after the agreed height. Test early recovery, a missing file, an already spent note and competing claims. At most one party can consume each note. |
| 3. Requests needed by that dapp | Keep the permission surface tied to a real use case. | Add a consented collection read or a narrowly defined send or claim first. Show the origin, account, assets and fees. Reject unsupported effects. Include refusal, stale permissions and recovery tests. |
| 4. Contract interactions and NFT callbacks | These operations can change more than balances. | Choose a real contract or collection. Verify simulated account, note, storage and fee effects against the user's review before asking for a signature. Reject any unrecognized change. |

## Server wallets

Start with a [signing service called from the browser](./guides/wallet.md#use-a-server-backed-signer). Validate the selected EVM address, exact typed data, cancellation, consent and returned signature with a real partner. This keeps the existing browser account lifecycle.

For a standalone Node process, the development build now isolates each session's SQLite database. A read-only trial with the old store handling left a database after cancellation. A second process reopened it at the prior height. Repeating the trial with the new cleanup left no store in the isolated home or temp directory. This covered sync and disposal only. A server pilot still needs a funded transaction, concurrent tenants, a process kill between saving and broadcasting, and reconciliation after restart using the application's durable record. Decide who removes orphaned directories before enabling a long-running service.

Contract-only ERC-1271 validation, P-256 passkeys, multiple user signers and Ethereum bridging each need a separate design and an identified use case.

## Distribution and mainnet

- **Public npm beta** needs a chosen license, release owner, migration instructions from the archive, versioned compatibility notes, reproducible package checks and a deliberate decision to publish under a beta tag.
- **Mainnet** needs verified network and protocol support, named owners for Guardian, RPC, note transport and proving, practiced outage and Guardian rotation procedures, and independent review of authorization, recovery and data disclosure. Keep testnet as the supported network until those decisions are made.
