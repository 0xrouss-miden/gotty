---
name: gotty-miden
description: Integrate or troubleshoot @gotty/miden in a browser app. Use for Miden Testnet accounts, balances, USDCx payments, checkout and recovery with an existing EVM wallet.
---

# Gotty Miden

Keep the app’s login and wallet picker. Gotty runs in the browser, the selected EVM wallet signs EIP-712 messages, and Guardian stores account state and co-signs transactions.

Use mocks for development. Check for explicit permission before opening a live wallet prompt, enrolling MFA, submitting, retrying or publishing. The user signs and verifies with their own accounts. Keep codes, keys, private files and operation records out of chat, logs and Git.

## Automate a test run

- Automate local fixtures and read-only checks first. For live automation require explicit authorization for the specific test and actions in this run. This skill grants no standing permission. Never carry consent to another run.
- When the user explicitly requests automated sandbox MFA testing, use the provider's test-account workflow in an isolated profile with a disposable test identity and a test factor created for this run. Verify the sandbox before enrollment. Never access a personal inbox, use an existing factor or disable a challenge. If a test credential is unavailable, report the missing fixture and continue independent checks.
- Test cancellation, wallet switching and reloads. Count sign-in and signing challenges separately. For a transfer, confirm the Testnet, amount and recipient against the approved test case. After a lost reply check the original receipt before any retry. Remove disposable test data once recovery is complete.

## Find the installed SDK

From the app root, run the [offline checker](scripts/check.mjs).

```sh
skill=.agents/skills/gotty-miden
node "$skill/scripts/check.mjs"
```

For other locations, use `scripts/check.mjs` relative to this skill. The default check covers the SDK, `@gotty/miden/operations` and `@gotty/miden/dapp`. Add `--vite` at the Vite root to check Miden deduplication. Use `--dynamic` for `@gotty/miden/dynamic` and `--wallet-adapter` for `@gotty/miden/wallet-adapter`.

If the SDK is missing, verify the supplied private archive’s checksum and install it from the app’s `vendor/` folder. For a local build, run `npm ci` and `npm run pack:sdk` in Gotty. Keep the archive available to CI and rerun the checker. Avoid the public registry.

For upgrades, read **Upgrade from 0.23.0** in the current private build’s `guides/wallet.md`. Preserve account IDs, operation records and original private files. Back up any Miden 0.17 IndexedDB store the app reuses before the one-way upgrade.

## Choose a starting point

Use the printed SDK directory (`sdk/` in Gotty). Match imports to `package.json` exports. Read only the relevant files under `guides/`.

| Task | Read |
| --- | --- |
| Connect, recover an account or configure Vite, Next.js or Dynamic | `wallet.md` |
| Show balances, watch updates or page history | `account.md` |
| Send or claim in one tab | `first-payment.ts` and `payments.md` |
| Prevent duplicate orders or check a receipt after reload | `durable-payment.ts` and `recovery.md` |
| Accept requests from another origin | `checkout.md` and, for React, `react.md` |
| Deliver private notes, NFTs or swap files | `private-notes.md` or `swaps.md` |

For sends, claims and order recovery, read [payment safeguards](references/payments.md) **before** opening the session. Save the proposal before signing and the transaction ID before broadcast. After a timeout, check the original order.

## Connect the selected wallet

- Adapt a provider with `fromEip1193({ provider, address })` or a signer with `fromTypedDataSigner({ address, signTypedData })`. Sign the exact supplied data. If the signing callback performs async verification, then await `beforePrompt?.()` and check the callback signal immediately before signing.
- Connect on a user action. For reads, call `connectMiden({ wallet, signal })` and reuse the session. Show `session.address` for receiving. Pass the saved `session.id` as `accountId` for recovery with the same key and Guardian. Let the user choose among ambiguous matches.
- On wallet switch, logout or teardown, abort the host controller, discard stale results and await `session.close()`. When `session.signal` ends, offer reconnection.

Run the app’s typecheck, browser build and relevant tests. Exercise refusal and wallet changes with mocks. Report any live steps separately.

For failures, check [installation](references/troubleshooting.md#install-or-browser-build), [wallet prompts](references/troubleshooting.md#wallet-or-session) or [interrupted payments](references/troubleshooting.md#interrupted-payment).
