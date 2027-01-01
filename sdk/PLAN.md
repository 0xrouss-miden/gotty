# Finishing the browser SDK

**Private testnet beta · 31 December 2026**

An app should be able to add **Use Miden** beside its existing EVM login. The app supplies the selected wallet, the user reviews a payment and signs with that wallet, and Guardian co-signs and stores the account state. The user can return from a clean browser with the same key. A new Miden wallet installation would defeat the point.

Finish the browser payment path first. Give two independent teams the [same package and quickstart](./README.md). Their first confirmed payment is the adoption test. Use the first real integration to decide which additional operations deserve support.

## What works today

| Capability | Evidence and limits |
| --- | --- |
| One EVM owner plus Guardian | [Two sessions](../demo/README.md#sdk-021-with-two-active-sessions) can recover the same account without rotating signers. Apps retain their login. A new session still needs wallet approval. |
| Provider or signing callback | [Reown, Privy, Dynamic and ethers examples](../examples/README.md#tested-wallets-and-environments) exercise two inputs. Other compatible wallets can use those inputs. Certification applies only to the environments recorded. |
| Send, claim and recover | [The dev.12 funded run](../examples/VERIFICATION.md#payment-recovery-on-the-retained-archive) recovered a 0.01 test USDCx receipt after a lost reply and again after the claim in a fresh payer profile. [Private transfers](./guides/private-notes.md) can recover the note file from Guardian. |
| Device or remote proof | [0.23 on testnet](../examples/VERIFICATION.md#a-faucet-claim-proved-on-the-device-in-0230) recorded a locally proved claim and recovery. Remote proving remains the default. Local proving keeps the witness off the remote prover. Guardian and RPC still receive the data described in [the disclosure](./guides/wallet.md#generate-the-transaction-proof-on-the-users-device). |
| More than the first payment | [Private swaps](./guides/swaps.md), [checkout permissions](./guides/checkout.md), [React integration](./guides/react.md), [operation recovery](./guides/recovery.md) and [standard NFT transfers](../examples/VERIFICATION.md#a-private-non-fungible-transfer-from-privy-to-reown-in-0200) have specific supported flows. Arbitrary contract calls need separate review logic. |

The [0.23.0 archive](../CONTRIBUTING.md#reproduce-the-historical-0230-release) is the historical distribution baseline. Its Miden 0.17.8 dependency cannot sync after the testnet validator change. The [current package](./package.json) is a private development candidate. It [uses Miden 0.19.2 and OpenZeppelin 0.22.0](./guides/wallet.md#upgrade-from-0230) for live sync. The first payment guide uses portable operation records and waits for exact inclusion. A broken progress listener cannot change a payment result. A storage callback that tries to read the reserved account gets [an explicit conflict](./guides/recovery.md#recover-an-operation-after-a-reload) instead of waiting indefinitely. The [dev.2 reorganization](../ARCHITECTURE.md) keeps the nine package entry points and version 1 operation records. Previous testnet receipts belong to their original releases. [Earlier design decisions and results in Spanish](./HISTORY.md)

## First release decision

**The dev.12 beta remains open.** [The verified archive and trial ZIP](../examples/VERIFICATION.md#development-build-0240-dev12) passed internal checks on one Mac. The physical wallet and device checks, live signing MFA, independent dapp and both first integrations remain outstanding.

**Phase 2 closed for dev.3 with seven wallet checks passed and one skipped.** The [recorded run](../examples/VERIFICATION.md#development-build-0240-dev3) covered a funded send and claim, cross-version recovery, a lost submission response, an independent native round trip and a payment to Bread. [MetaMask Mobile over WalletConnect](../examples/VERIFICATION.md#phone-rejection-retry-and-authenticator-claim) covered reconnection, rejection and a successful retry. Brave recovered both accounts and their balances on the same Mac. We skipped repeating that order on a second physical computer. Cross-computer recovery remains unverified for this run.

**Phase 3 starts with [two independent teams](../trials/first-payment/README.md).** The [candidate workflow](../CONTRIBUTING.md#prepare-a-private-candidate) generates a versioned trial ZIP from the SDK that synced with Guardian. Keep the dev.3 ZIP for historical evidence only. [Repeat the wallet checks](#when-to-repeat-internal-checks) on the current build and agree on the participants before sharing it. Public distribution is a separate decision.

1. **Recruit and prepare.** Choose one app with an EIP-1193 provider and another with a typed-data signer. Each team prepares its own funded test wallet and recipient before its developer sees the exercise.
2. **Time the first integration.** Give both teams the same ZIP. Each developer must show a Miden address and obtain a matching receipt for one public payment of 0.01 test USDCx in less than 30 minutes from opening the instructions. Include prompts and network delays. Both first attempts must succeed without help.
3. **Verify each team's order.** Time recovery separately in a clean browser on a second physical device. Match the address, receipt and balance after fees. Confirm a single payment and no unresolved attempts. [Score reruns separately](../trials/first-payment/README.md#score-the-first-attempts).

For each run, record time to address, time to receipt, number of prompts by purpose, proof mode, proof duration, first point of confusion and any intervention. Keep identifiers and private files out of shared logs. The earlier [pilot](../demo/README.md#testnet-evidence) saw five prompts to first confirmation in one flow. Measure each connector separately. Separate key discovery, lookup and session approval from the spending signature. Reuse the live session for reads. If onboarding dominates, investigate fewer Guardian prompts before adding more signers.

## When to repeat internal checks

- **Signing integration or verification policy changes.** Repeat the [signing checks](../demo/README.md#check-signing-verification). The [initial Dynamic claim](../examples/VERIFICATION.md#dynamic-claim-recovery) used email. On the subsequent payment, the tester confirmed an authenticator app for the three recovery signatures and the claim. The sandbox checks also covered cancellation, delayed verification, retry and reconnection.
- **Package bytes change.** Preserve the [candidate archive and checklist](../CONTRIBUTING.md#prepare-a-private-candidate). Repeat the release checks, including previous receipts, cancellation, lost response, balances and fees. Require the exact order, transaction ID and block. The [durable order example](./examples/durable-orders/README.md) runs locally without funds.

## What to build next

| Priority | Why | Evidence to finish |
| --- | --- | --- |
| 1. Native wallet and independent dapp | Existing examples can hide incompatibilities. | The native client round trip and a payment to Bread have testnet evidence. Complete one order in an independently maintained Miden app. Record the first unsupported request, what the user saw, the receipt and recovery after a reload. |
| 2. Private recoverable USDCx | This extends the public recovery flow if users need a fallback for failed private delivery. | Back up the original private P2IDE file before signing. Deliver it confidentially. On separate notes verify a recipient claim and a sender recovery from a fresh device after the agreed height. Test early recovery, a missing file, an already spent note and competing claims. At most one party can consume each note. |
| 3. Requests needed by that dapp | Keep the permission surface tied to a real use case. | Add a consented collection read or a narrowly defined send or claim first. Show the origin, account, assets and fees. Reject unsupported effects. Include refusal, stale permissions and recovery tests. |
| 4. Contract interactions and NFT callbacks | These operations can change more than balances. | Choose a real contract or collection. Verify simulated account, note, storage and fee effects against the user's review before asking for a signature. Reject any unrecognized change. |

## Server wallets

Start with a [signing service called from the browser](./guides/wallet.md#use-a-server-backed-signer). Validate the selected EVM address, exact typed data, cancellation, consent and returned signature with a real partner. This keeps the existing browser account lifecycle.

For a standalone Node process, the development build now isolates each session's SQLite database. A read-only trial with the old store handling left a database after cancellation. A second process reopened it at the prior height. Repeating the trial with the new cleanup left no store in the isolated home or temp directory. This covered sync and disposal only. A server pilot still needs a funded transaction, concurrent tenants, a process kill between saving and broadcasting, and reconciliation after restart using the application's durable record. Decide who removes orphaned directories before enabling a long-running service.

Contract-only ERC-1271 validation, P-256 passkeys, multiple user signers and Ethereum bridging each need a separate design and an identified use case.

## Distribution and mainnet

- **Public npm beta** needs a chosen license, release owner, migration instructions from the archive, versioned compatibility notes, reproducible package checks and a deliberate decision to publish under a beta tag.
- **Mainnet integration** uses [explicit deployment profiles and Guardian rotation](./guides/networks.md). Public probes and simulated outage tests can run without funds. For production, name owners for Guardian, RPC, note transport and proving. Rehearse a funded send, claim and rotation with recovery on a fresh device under live conditions. Require independent human review of authorization, recovery and data disclosure. Keep Testnet as the supported pilot until those decisions are made.
