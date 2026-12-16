---
name: gotty-miden
description: Integrate or troubleshoot @gotty/miden in a browser app using an existing EVM wallet. Use for Gotty setup, Miden Testnet account recovery, USDCx sends and claims, receipt checks and checkout. Skip unrelated Ethereum or native Miden development.
---

# Gotty Miden

Keep the app's login and selected wallet. The browser runs Miden, the EVM wallet signs EIP-712 and Guardian stores account state and co-signs. Target **Miden Testnet**. Start with the smallest requested flow.

Implement and test locally by default. Before opening live wallet prompts, enrolling MFA, submitting, retrying or publishing, check that the user authorized that specific action. Leave signing and verification to the user. Keep codes, keys, private note files and operation records out of chat, logs and Git.

## Locate the matching SDK

1. Inspect the app's package manifest, lockfile, bundler and selected wallet interface. From the app directory, run `node .agents/skills/gotty-miden/scripts/check.mjs`. If installed elsewhere, use the path to [scripts/check.mjs](scripts/check.mjs) beside this skill. For the documented Vite `resolve.dedupe` setup run from the Vite root with `--vite`. Add `--dynamic` or `--wallet-adapter` for those entries. The checker reads local npm files and peer versions offline.
2. If the SDK is missing, use the approved private archive, verify its SHA-256 against the supplied checksum and install the exact file from the app's `vendor/` directory. Keep it available for CI. If you only have the Gotty checkout, run `npm ci` and `npm run pack:sdk` there to build a local development archive. Rerun the check after installation. Never substitute the public registry or the historical 0.23.0 archive. Preserve saved account IDs, handles and original files during upgrades.
3. Use the printed SDK directory for `README.md`, `package.json` and the `guides/` files below. In the Gotty repo these live in `sdk/`. Import only the manifest's public entry points. Copy a TypeScript starter into the app or adapt its logic, preserving existing app changes. Use local imports for the copied starters.

| Goal | Read under `guides/` | Start with |
| --- | --- | --- |
| Connect, migrate, configure Vite or Next.js | `wallet.md` | Selected wallet, browser-only action and explicit account selection |
| Show a balance, watch updates or page history | `account.md` | `session.refresh()`, `watchAccount` or `getHistory` |
| Send or claim in a single tab | `first-payment.ts`, `payments.md` | `openPayments` and a saved proposal ID |
| Prevent duplicate orders or recover after a lost response | `durable-payment.ts`, `recovery.md` | `payOrCheckOrder` with a customer-bound store |
| Accept another origin's requests | `checkout.md`, then `react.md` for WalletProvider | `@gotty/miden/dapp`, explicit origin and feature consent, one shared journal |
| Deliver private notes, NFTs or swap files | `private-notes.md` or `swaps.md` | Await disclosure consent and required private backups before signing |

Troubleshoot [install or build failures](references/troubleshooting.md#install-or-browser-build), [wallet prompts](references/troubleshooting.md#wallet-or-session) or [interrupted payments](references/troubleshooting.md#interrupted-payment).

## Bind the selected wallet

- Use `fromEip1193({ provider, address })` for the selected provider or `fromTypedDataSigner({ address, signTypedData })` for a recoverable signature over the exact supplied data. After async verification, await `beforePrompt?.()` and check the callback signal immediately before signing. For Dynamic's adapter use `@gotty/miden/dynamic` and the `onStepUp` flow in `wallet.md`.
- Start from a user action. Use `connectMiden({ wallet, signal })` for reads. For payments, choose the matching starter up front so the session saves both checkpoints. In Next.js, load the SDK in a Client Component on demand. In Vite, apply the guide's worker, WASM and dependency settings.
- Display `session.address` for receiving. Save `session.id` for recovery with the same EVM key, Guardian and `accountId`. Let the user choose among ambiguous matches. Reuse the session for reads. On switch, logout or teardown abort the host controller, discard stale results and await `session.close()`. Handle `session.signal` ending and offer explicit reconnection.

## Review a public payment

- For a new USDCx order use the Miden recipient, `parseAmount` on decimal text (six places), and `reusePendingProposal: false`. Show the actual recipient, amount, fee and visibility from the send review. For a claim, let the user select a note from `session.refresh()` and review `session.prepareClaim(note.id)` separately.
- Public reviews omit prover details. Use the connection's mode and network. The default remote prover at `midenTestnet.proverUrl` receives the witness. For local-only proof, pass `proving: 'local'` when connecting and never fall back silently. The unmodified single-tab starter uses remote proving.
- On decline, call `session.cancelReview(review.id)`. On acceptance, reserve the order before `session.authorize(review.id)`. For shared storage enforce atomic uniqueness for both order and proposal.
- Persist `review.operation`. In `onOperationUpdate`, use `mergeOperationHandle` to save the transaction ID and expiry to that record before broadcast. Await storage, propagate failures and avoid session reads inside callbacks.

## Recover the original order

`openPayments` uses per-tab storage. For durable recovery, omit `confirm` in `payOrCheckOrder` on reload. The helper opens and closes a session per call, so checking an existing order can require identity prompts. For custom storage, use `parseOperationHandle(value, session.id)` and match the order's saved proposal ID.

| Evidence | Action |
| --- | --- |
| Proposal only | Use `session.getOperationStatus(handle)`. A proposal-only confirmation cannot establish exact inclusion. |
| Saved transaction ID and expiry | Use `waitForInclusion(session, handle)` from `@gotty/miden/operations`. Require the matching transaction and block. For invoices also verify the public output against the original recipient, asset and amount as in the durable starter. |
| Timeout, lost reply, `pending` or `unknown` | Keep the order unresolved. Check it again without creating a second payment. |
| `expired` or `replaced` | Treat this attempt as terminal. Any new payment needs a separate decision. |

## Verify the change

Run the host's typecheck, relevant tests and browser build. Test wallet changes and cancellation with mocks. For payments cover decline, failed persistence, duplicate clicks, reload and a lost response. Verify that a status check never authorizes a second payment. Report the SDK version, files changed, checks run and any remaining live steps. Separate simulated results from testnet evidence.
