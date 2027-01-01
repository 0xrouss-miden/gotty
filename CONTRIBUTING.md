# Contributing to Gotty

For an app integration, start with the [SDK quickstart](./sdk/README.md). To change Gotty itself, see [how a payment works](./ARCHITECTURE.md) and [where the tests live](./AGENTS.md#work-on-gotty).

## Develop and package

From the repository root, use Node.js 22.13 or later on the 22.x line, or Node.js 24 or later. Install Chrome for browser tests. If it lives in a custom location, set `GOTTY_CHROME_PATH` to its executable.

```sh
npm ci
npm run verify
```

The [SDK workflow](./.github/workflows/sdk.yml) runs this verification on Node 22.23.3. It checks both the SDK and bridge archives for missing entry points, declarations and stale build outputs. It also checks the SDK and API on Node 22.13.0, 24 and 26. If TypeScript runs out of heap on a smaller machine, use the same limit as CI with `NODE_OPTIONS=--max-old-space-size=4096 npm run verify`.

### Focused checks

| Command | What it checks |
| --- | --- |
| `npm test` | SDK and bridge builds, wallet signatures, sessions, payments, swaps and recovery |
| `npm run test:bridge` | Local provider quotes, transfers, receipt matching, recovery, refunds and network separation |
| `npm run check:bridge` | Live Testnet quotes for all ten routes in Chrome and a reconnect with zero spending signatures. Reports unavailable Epoch quotes separately. See [funded checks](#check-live-bridge-transfers). |
| `node --experimental-strip-types bridge/scripts/check-portal.mjs ../bridge-portal` | Compare Testnet and NEAR receive routes to a local checkout of the [pinned portal](https://github.com/0xMiden/bridge-portal/tree/31921433e04611f9f3fe8ff528bbc0e2b91097d1) before changing deployments |
| `npm run pack:bridge` | Build a private `@gotty/bridge` archive in `bridge/` |
| `npm run check` | TypeScript across the demo, SDK, guides and tests |
| `npm run lint` | ESLint across the SDK, demo, examples and tests |
| `npm run check:api` | Public types against the [multi-network reference](./scripts/api/README.md) and runtime exports |
| `npm run test:orders` | Recover the [same order](./sdk/examples/durable-orders/README.md) after reopening SQLite and the wallet |
| `npm run test:coverage` | Run the Node suite twice with separate V8 reports for loaded SDK TypeScript and compiled JavaScript |
| `npm run check:performance` | Install the archive in a clean Vite app, measure five entries and check the first local wallet prompt in Chrome |
| `npm run test:demo` | Vite startup before the first build |
| `npm run build` | SDK compilation and static demo build in `demo/dist/` |
| `npm run test:examples` | Wallet prompts, backup and recovery in Chrome, including reloads during Fund account |

The examples use a separate install. Run `npm run build --workspace ./sdk`, `npm run build --workspace ./bridge` and then `npm ci --prefix examples` before `npm run test:examples`. Repeat after SDK or bridge changes. Full verification does this automatically. The browser suite runs two files at a time to bound simultaneous Vite builds and Chrome instances on shared machines.

### Check the installed package

`npm run pack:sdk` writes a private archive to `sdk/`. Use `npm run verify:package` to check the public API, compare two builds and exercise installed consumers. You can also run each check separately.

| Command | What it checks |
| --- | --- |
| `npm run test:skill` | Local documentation links, a copied skill and missing or incompatible dependencies |
| `npm run test:package` | TypeScript, Vite, both wallet inputs and a local proof in Chrome |
| `npm run test:next` | Next.js with Turbopack and webpack, reloads and browser storage cleanup |
| `npm run test:dapp` | Checkout permissions, duplicate requests and recovery across tabs |
| `npm run check:mainnet` | Install the SDK and check Mainnet in Chrome with an allowlist for public RPC and Guardian reads. No wallet, private lookup or submission. |
| `npm run check:assets` | Read the ten pinned public issuer contracts and compare their IDs, commitments, symbols and decimals on both chains. |
| `npm run check:testnet` | Live Guardian status, Miden sync and fee asset, stopping before account lookup |

To include the last check in a full run, use `npm run verify -- --testnet` or select **Also verify read-only testnet sync** in the manual GitHub workflow.

To check an upgrade between two Testnet releases, set `GOTTY_DAPP_TARBALL` to the host archive and `GOTTY_TESTNET_MERCHANT_TARBALL` to the merchant archive. Run `npm run test:dapp` and repeat with the archives reversed. Each origin uses its own install. These pairings must refuse a Mainnet connection. Full verification always uses the same new archive on both sides and exercises the Mainnet grant.

### Coverage and performance

The [coverage job](./.github/workflows/sdk.yml) pins Node 22.23.3. Some tests import source and others exercise the builds. The reports overlap and neither includes browser code that only runs in Chromium, Safari or a worker. Compare like filters on the same Node version. At `81904bd` the source run covered 78.53% of lines and the compiled run covered 64.81%. The floors in [package.json](./package.json) allow for small differences in branches reached between runs. The storage tests use an in-memory IndexedDB in Node. The browser suites separately hold a real connection past the deletion deadline and switch the checkout between two payers.

Full verification applies [consumer budgets](./scripts/performance/consumer.test.mjs) to the same archive it installs for Next.js and checkout. To compare two local archives, set `GOTTY_BASELINE_TARBALL` to the earlier one and `GOTTY_SDK_TARBALL` to the current one and run `npm run check:performance`. Only the current build has to meet the size and time limits. Initial JS follows static imports. Deferred chunks, worker assets and the 22,111,842-byte Miden WASM are reported separately. Vite can emit worker and WASM assets while tree-shaking the host out of the frame. The Chrome checks measure actual requests and reject a simulated key discovery prompt before account lookup. The broad time limits catch stalls on shared runners. Use the byte and request counts to compare changes.

The multi-network work keeps the original startup, discovery, worker and WASM ceilings. The operations reader now validates the selected genesis and scoped receipts. Its minified budget is 5,000 bytes, including 2,150 bytes compressed. Deferred root code, including Guardian rotation, has a 280,000-byte compressed limit. The install archive, including declarations and recovery guides, has a 270,000-byte limit. Keep all five entry measurements when reviewing a change.

### Build diagnostics

The [browser build plugin](./scripts/client-build.ts) groups two repeated Rollup diagnostics by dependency. React Query, Base UI, Headless UI and Turnstile ship `use client` directives for server component boundaries. The demo and examples are browser-only. Rollup ignores misplaced purity comments in Privy, ox and Zod, which can retain extra code. Counts remain visible. Other diagnostics pass through unchanged, including the size warning for Miden's deferred JavaScript. The [checkout build test](./examples/tests/checkout-build.test.mjs) checks that the optional React signer and Miden runtime stay out of both merchant entry graphs.

The pinned Miden runtime requests glob 11. Dynamic's MetaMask dependencies request the former QR package and uuid 9. Coinbase's client still requests axios-retry, and the Safe Apps SDK used by the examples requests the retired Safe gateway SDK. The lockfiles preserve their declared ranges. Recheck these chains with `npm ls --all glob @paulmillr/qr uuid axios-retry` and `npm ls --prefix examples --all glob axios-retry @safe-global/safe-gateway-typescript-sdk` when upgrading the clients. The native MockChain binding can also report missing MASM source files during simulation. Keep that diagnostic visible and check the test outcome separately.

### Check wallets without a person

These checks need no phone, funded wallet or manual step. Set `GOTTY_SDK_TARBALL` to test an existing archive. The default packs the workspace.

| Command | What it checks |
| --- | --- |
| `npm run check:payments` | Two new wallets on Miden Testnet. Covers logins, a refusal, a lost reply and a claim on a fresh profile. A new device delivers an earlier private payment to a wallet without Gotty through Note Transport and sees its claim. The note file of another comes back from Guardian. It asks the public faucet for 1 test USDCx and takes about three minutes. |
| `npm run check:metamask` | Every Gotty message and a refusal through the signing code that MetaMask publishes |
| `npm run check:iphone` | A session in Safari whose page stays frozen for 35 seconds behind another app. Needs Xcode with an iPhone 17 simulator and an idle Mac. |

They leave out wallet app screens, a physical phone, live MFA and accounts created by an earlier version.

### Test Dynamic signing MFA

`npm run check:dynamic-mfa` checks the demo's public sandbox settings in a fresh Chrome profile. It stops before login. To automate a specifically authorized live MFA test, provide the sandbox's static [Dynamic Test Accounts](https://dynamic-docs.mintlify.app/docs/platform/console/test-accounts) code as `GOTTY_DYNAMIC_TEST_OTP` in the test environment or the ignored `demo/.env.local`. Keep it out of `VITE_` variables, command arguments, chat and logs. Never supply a personal code.

Run `npm run check:dynamic-mfa -- --live` for one new sandbox test identity. It pairs a fresh test authenticator, signs in again and counts login and signing challenges separately. It cancels the first signing challenge, then checks one Gotty identity signature with the embedded wallet. The runner signs out and closes the temporary browser. The sandbox may retain a test user and wallet. The check makes no payment. A missing factor or a signature without the required challenge fails the check.

For a funded run, first use `npm run check:dynamic-mfa -- --arc` to check the sandbox without signing in. With explicit authorization for the transfer, run `npm run check:dynamic-mfa -- --arc --live`. After the first reload, fund the printed disposable address with at least 0.55 USDC on [Arc Testnet](https://faucet.circle.com/) within 20 minutes. The test approves exactly 0.5 USDC and deposits it to the same wallet's Miden account through Circle xReserve. It caps total Arc gas at 0.05 test USDC and the Miden claim fee at 0.001 test USDCx.

The test uses the demo's Dynamic embedded wallet and requires authenticator verification for the approval, deposit and claim. It reloads after each Arc transaction, forwards the claim once, discards the reply and checks the same claim after two more reloads. A separate page keeps the disposable authenticator in memory. Ending the run discards access to the wallet and any remaining test funds. If Test Accounts was enabled for this run, restore its previous setting and remove the temporary code.

### Check live bridge transfers

Use only disposable Testnet assets. Run the preflight above to list route IDs. For a funded check, specify the routes in order, starting with a Circle route to cover Miden fees. For example, to check Arc and then Agglayer ETH, run

```sh
npm run check:bridge -- --funded circle:arc-testnet:miden-testnet:v1 agglayer:sepolia:eth:miden-testnet:v1
```

Send faucet assets to the printed address within 20 minutes of each prompt. The command authorizes one transfer per selected route, including any exact approval and one claim. It uses 0.5 USDC on Arc, 1 USDC plus up to 0.4 USDC for Circle forwarding, 0.00001 Sepolia ETH for native Agglayer, or one mock token for the other routes. Include gas on each source chain. Arc uses USDC for gas. The [route catalog](./bridge/src/catalog.ts) distinguishes Circle USDC from mock USDC.

The test uses the demo’s funding journal and tracking code in an isolated Chrome profile. It reloads after each wallet transaction, forwards the Miden submission once, drops the response and checks the original claim twice across reloads. Independent RPC checks match the recipient, asset, amount and consumption block. Epoch also requires a single matching solver transaction in the payment block. A missing quote, timeout or unresolved payment cannot pass as a funded result.

The disposable key lives in memory. Ending the process discards access, including to pending funds. Reload recovery is tested within the run. The command never accepts a wallet key. It does not exercise login screens or NEAR Intents, which has no Testnet route.

### Simulate an expired Epoch deposit

With Foundry's `anvil` on your path, run `npm run check:epoch-refund`. This needs a public Sepolia RPC and an Epoch Testnet quote. The command starts a temporary local fork, funds a new account on that fork, and leaves its deposit unallocated. It advances the fork clock through intent expiry and the 65-minute withdrawal delay. It checks the original balance after restoring a lost refund reply from the wallet hash. Count this as a simulation. All transaction submissions stay on the local fork.

### Verify an existing Epoch refund on Sepolia

For a disposable wallet that deposited its only mock USDC, supply the public transaction hashes in order. The three calls must be consecutive transactions from the same wallet in separate blocks.

```sh
npm run check:epoch-refund -- --verify DEPOSIT_HASH RECOVERY_HASH REFUND_HASH
```

This mode only reads public Sepolia data from PublicNode. It checks the registration, the 65-minute withdrawal delay, both token transfers, the wallet and lock balances at the relevant blocks, and the final allowance. It needs no wallet or Anvil. Record intent expiry and reload behavior during the live run because the public receipts alone cannot establish either.

## Prepare a private candidate

1. Write the changes for integrators under **Unreleased** in the [changelog](./CHANGELOG.md). Run `npm run beta:prepare -- <version>` with a newer development version. Review and commit the updated SDK, demo dependency, lockfiles, both READMEs, [participant instructions](./trials/first-payment/START.md) and changelog. Skip this step for an existing version.
2. From a clean checkout with Chrome, public testnet access, `tar`, `zip` and `unzip`, run `npm ci` and `npm run beta:verify`. This includes read-only sync. It saves the archive tested by the browser consumers, its checksums, the Git commit and the checklist under `artifacts/<version>/`. It then stages the participant ZIP and its checksum under `artifacts/trials/<version>/`.
3. Check both digests. Run the [wallet checks](#check-wallets-without-a-person) on that exact SDK archive. Complete the [checklist](./scripts/release/checklist.md) and record the [candidate results](./examples/VERIFICATION.md). Keep the ZIP private until the [trial prerequisites](./trials/first-payment/README.md#prepare-both-sessions) are met.

From the repository root, use the candidate selected by the SDK manifest.

```sh
version=$(node -p "require('./sdk/package.json').version")
export GOTTY_SDK_TARBALL="$PWD/artifacts/$version/gotty-miden-$version.tgz"
(cd "artifacts/$version" && shasum -a 256 -c SHA256SUMS) &&
  (cd "artifacts/trials/$version" && shasum -a 256 -c SHA256SUMS) &&
  npm run check:payments &&
  npm run check:metamask &&
  npm run check:iphone
```

Use `npm run beta:trial` to reproduce the ZIP from the retained archive offline. It checks the original verification record, archive and checksums, and refuses to replace a different ZIP for the same version. The ZIP includes only the SDK, its checksum, its quickstart and guides, and the participant instructions. Record its digest in both scorecards.

The scripts preserve earlier evidence. A different commit or digest needs a fresh output directory or a new version. Tagging, publishing and pushing are separate steps.

Different zlib builds can compress identical files differently. To compare platforms, run `gzip -dc gotty-miden-*.tgz | shasum -a 256` in the candidate directory and compare the result with `tarSha256` in `verification.json`. Keep the original archive for the wallet checks.

See the [beta plan](./sdk/PLAN.md) for remaining checks and the [developer trial](./trials/first-payment/README.md) for the first-payment exercise.

## Browser regression on testnet

`npm run test:browser` opens a temporary Vite app in Chrome. It uses a dedicated, funded, idle testnet sender. Set these values privately in the local test environment.

| Variable | Value |
| --- | --- |
| `GOTTY_TESTNET_SIGNER_KEY` | Test signing key, used in the Node process |
| `GOTTY_TESTNET_ACCOUNT_ID` | Sender’s existing Miden account ID |
| `GOTTY_TESTNET_RECIPIENT` | A different Miden Testnet address |
| `GOTTY_SDK_TARBALL` | Optional path to a verified archive. The default packs the workspace. |

The test checks failed storage, cancellation, private disclosure refusal and missing backups. The browser intercepts approval uploads, proofs and submissions. See [confirmed testnet transfers](./demo/README.md#sdk-030-with-private-notes-and-interrupted-submission) for separate live evidence.

Since 0.6.0 these checks use local reviews and block proposal writes. Earlier versions could leave unsigned drafts. Guardian 0.20.0 counts expired drafts against the same account state and nonce. Our historical fixture hit its 20-proposal limit after repeated runs. If only expired drafts remain, the Guardian operator can increase the limit so the next authorized transaction can advance the nonce. See [Guardian proposal admission](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/push_delta_proposal.rs#L383-L422).

## Reproduce the historical 0.23.0 release

Use this build only to reproduce the recorded pilot. It cannot sync the current testnet. For new integrations, [install the current SDK](./README.md#install-the-testnet-sdk). For existing apps, see the [upgrade notes](./sdk/guides/wallet.md#upgrade-from-0230).

In a comparison app, use GitHub CLI with read access to this private repository.

```sh
mkdir -p vendor &&
  gh release download sdk-v0.23.0 --repo 0xrouss-miden/gotty \
    --pattern gotty-miden-0.23.0.tgz --dir vendor &&
  printf '%s\n' '24f62d6d6acc1379214a3f0931a33ec8b93e794bbb5c170fd699bd6b5b040948  vendor/gotty-miden-0.23.0.tgz' \
    | shasum -a 256 -c - &&
  npm install ./vendor/gotty-miden-0.23.0.tgz
```

Commit the app lockfile and make the verified archive available at the same path in CI. A workflow in another private repository needs `Contents: read` for Gotty to download the asset. To reproduce the checksum from the `sdk-v0.23.0` tag, use `umask 022` before a fresh checkout, then run `npm ci` and `npm run pack:sdk`.

[GitHub release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.23.0) · [0.23.0 guide](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/sdk/README.md) · [GitHub Actions token scope](https://docs.github.com/en/actions/concepts/security/github_token)
