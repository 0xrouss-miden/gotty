# Gotty

Use an app's existing EVM wallet to open or recover a Miden Testnet account, review a payment and sign with EIP-712. Guardian holds the account state and co-signs. Reown, Privy and Dynamic are integrations of the same wallet interface.

| Start here | What you get |
| --- | --- |
| [Try the current SDK](./sdk/README.md) | A private development package, a [TypeScript payment example](./sdk/guides/first-payment.ts) and an exact receipt check. |
| [Work with a coding agent](#work-with-a-coding-agent) | A [portable skill](./.agents/skills/gotty-miden/SKILL.md) for app integration and [repository instructions](./AGENTS.md) for SDK changes. |
| [Upgrade from 0.23.0](./sdk/guides/wallet.md#upgrade-from-0230) | Current testnet compatibility and how to preserve account and payment records. |
| [Check the candidate](./examples/README.md#current-private-candidate) | Archive checksum, live network checks and [tested wallets](./examples/README.md#tested-wallets-and-environments). |
| [Prepare the developer trial](./trials/first-payment/README.md) | One private package, two wallet inputs and a scorecard for the first payment and recovery. |
| [Finish the browser beta](./sdk/PLAN.md) | Proposed release criteria, remaining tests and the next product decisions. |

## Work with a coding agent

In this checkout, point your agent at [AGENTS.md](./AGENTS.md) for development or [SKILL.md](./.agents/skills/gotty-miden/SKILL.md) for integration. Try this prompt in the app that owns the wallet.

> Use $gotty-miden to add a **Use Miden** button next to our existing login. Reuse the selected wallet, show the testnet receiving address and balance, and close the session on logout or wallet change. Test with mocks. Stop before any live wallet prompt.

### Use the skill in another app

If you received the test candidate, verify its [recorded SHA-256](./examples/README.md#current-private-candidate) before installation. Otherwise, [pack the SDK locally](./sdk/README.md#install-in-another-app). Install the private archive in your app. It contains the guides and TypeScript starters.

The skill lives separately in this repository. From the Gotty checkout, set `app` to your app's directory and copy the whole skill. The command stops if the destination already exists.

```sh
app=/absolute/path/to/your-app
skills=.agents/skills
test -f "$app/package.json" &&
  mkdir -p "$app/$skills" &&
  mkdir "$app/$skills/gotty-miden" &&
  cp -R .agents/skills/gotty-miden/. "$app/$skills/gotty-miden/" &&
  (cd "$app" && node "$skills/gotty-miden/scripts/check.mjs")
```

Use the default path for [Codex](https://learn.chatgpt.com/docs/build-skills) or [GitHub Copilot](https://docs.github.com/en/copilot/concepts/customizations/agent-skills). For [Claude Code](https://code.claude.com/docs/en/skills), set `skills=.claude/skills` instead and invoke `/gotty-miden`. For other agents, give the path to the copied `SKILL.md`.

The check prints the installed version and guide directory. It reads local npm files without running app code, contacting testnet or opening a wallet. For the [Vite setup](./sdk/guides/wallet.md#configure-vite), run it from the Vite root with `--vite` to check the Miden copy selected by `resolve.dedupe`. Add `--dynamic` or `--wallet-adapter` to check those optional peers. See [troubleshooting](./.agents/skills/gotty-miden/references/troubleshooting.md) for build, wallet and recovery issues.

For an app that already sends payments, try a recovery task.

> Use the Gotty skill to trace what happens when a customer reloads after a payment timeout. Check the saved order against the exact transaction and block. Add a regression test that fails if reloading requests another spending signature.

## Install the testnet SDK

Use the [development package](./sdk/README.md#install-in-another-app) for the current testnet. Miden 0.17.8 in the 0.23.0 archive fails to sync after the validator change. The new build uses Miden 0.19.0 and OpenZeppelin clients 0.21.0. [Miden release notes](https://github.com/0xMiden/web-sdk/releases/tag/v0.19.0) · [Guardian release notes](https://github.com/OpenZeppelin/guardian/releases/tag/v0.21.0)

### Reproduce the historical 0.23.0 release

For comparisons with the recorded pilot, use GitHub CLI with read access to this private repository from the app directory.

```sh
mkdir -p vendor &&
  gh release download sdk-v0.23.0 --repo 0xrouss-miden/gotty \
    --pattern gotty-miden-0.23.0.tgz --dir vendor &&
  printf '%s\n' '24f62d6d6acc1379214a3f0931a33ec8b93e794bbb5c170fd699bd6b5b040948  vendor/gotty-miden-0.23.0.tgz' \
    | shasum -a 256 -c - &&
  npm install ./vendor/gotty-miden-0.23.0.tgz
```

Commit the resulting lockfile in your app. For CI, make the verified archive available at the same path before running `npm ci`. A workflow in a different private repository needs a credential with `Contents: read` for Gotty to download the asset. [GitHub release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.23.0) · [0.23.0 integration guide](https://github.com/0xrouss-miden/gotty/blob/sdk-v0.23.0/sdk/README.md) · [GitHub Actions token scope](https://docs.github.com/en/actions/concepts/security/github_token)

## Use the wallet already connected to your app

Pass the EIP-1193 provider and address your app already selected, or a `signTypedData` function for that address. Call `connectMiden` from a user action. Abort the session on logout or wallet change. [Connect and check the first payment](./sdk/README.md#connect-an-existing-wallet)

- [Reown provider](./examples/reown/host.tsx), [Privy typed-data signer](./examples/privy/host.tsx) and [Dynamic adapter](./sdk/guides/wallet.md#dynamic-adapter)
- [Account reads](./sdk/guides/account.md), [payments](./sdk/guides/payments.md), [private notes and NFTs](./sdk/guides/private-notes.md) and [swaps](./sdk/guides/swaps.md)
- [Checkout permissions](./sdk/guides/checkout.md), [React wallet integration](./sdk/guides/react.md) and [recovery](./sdk/guides/recovery.md)

## Run the demo

Use Node.js 22.13+ on the 22.x line or Node.js 24+. Run these commands from the repository root.

```bash
npm ci
cp -n demo/.env.example demo/.env.local
```

Set `VITE_DYNAMIC_ENVIRONMENT_ID` in `demo/.env.local` to your public Dynamic sandbox environment ID. [Dynamic setup](./demo/README.md#dynamic-setup)

```bash
npm run dev -- --host localhost --port 5173
```

## Develop and package

The [architecture guide](./ARCHITECTURE.md) traces a payment from the host wallet to an exact receipt and maps each step to its tests.

From a fresh checkout, run `npm ci` and `npm run verify` with Chrome installed. This runs the [full CI job](./.github/workflows/sdk.yml), including a fresh install of the examples, Vite and both Next.js bundlers. CI also runs the SDK and API checks on the minimum Node 22.13.0, Node 24 and Node 26. Set `GOTTY_CHROME_PATH` if Chrome is in a custom location. To include the public read-only network check, use `npm run verify -- --testnet` or select **Also verify read-only testnet sync** when starting the workflow manually.

| Command | Result |
| --- | --- |
| `npm test` | Builds the SDK and tests wallet signatures, account sessions, payment effects, private SWAP creation and settlement, and recovery across sessions. |
| `npm run check:api` | Compares the nine public entry points with the [dev.1 declarations](./scripts/api/README.md) and checks runtime exports. |
| `npm run test:skill` | Copies the skill into a clean app, checks a freshly installed archive and exercises missing, incompatible and optional dependencies. No Chrome or wallet required. |
| `npm run check:testnet` | Opens the installed SDK in Chrome and checks live Guardian status, Miden sync, the fee asset and temporary store cleanup. Stops before account lookup. |
| `npm run test:next` | Builds an independent Next.js App Router app with Turbopack and webpack. Chrome checks both wallet inputs on first load and reload, then starts the Miden WASM client and verifies IndexedDB cleanup after a simulated failure while loading the genesis block. |
| `npm run test:package` | Installs the archive in empty apps, checks strict TypeScript with Bundler and NodeNext and both wallet inputs, then proves a private claim locally in Chrome on Miden's test chain. |
| `npm run test:dapp` | Installs the SDK archive in a local browser checkout and verifies origin permissions, duplicate requests and recovery in two wallet tabs. |
| `npm run test:examples` | After `npm ci --prefix examples`, checks Dynamic’s simulated signing prompts, sender backup recovery, partial browser-store failures and candidate recovery across wallet profiles in Chromium. |
| `npm run lint` | Checks the SDK, demo, examples and tests with ESLint, including promise handling in the browser SDK. |
| `npm run check` | Checks TypeScript across the demo, SDK and tests. |
| `npm run test:demo` | Checks that Vite can resolve the SDK and browser store before the first build. |
| `npm run build` | Compiles the SDK and builds the demo for static hosting in `demo/dist/`. |
| `npm run verify:package` | Checks the public types and runtime exports, compares file lists and SHA-256 from two builds, then tests the same archive with Vite, Next.js and checkout apps. |
| `npm run pack:sdk` | Builds the installable SDK archive in `sdk/`. |
| `npm run test:orders` | Closes and reopens the SQLite store and wallet to recover the [same order](./sdk/examples/durable-orders/README.md). |
| `npm run beta:verify` | Verifies a clean private candidate and saves the tested archive, SHA-256, Git commit and checklist in `artifacts/<version>/`. |

### Prepare a private candidate

Write the changes for integrators under **Unreleased** in the [changelog](./CHANGELOG.md). Run `npm run beta:prepare -- <version>` with a newer development version. This updates the SDK, demo dependency, both lockfiles and installation guide together and moves the notes under that version. Review and commit the diff. Skip preparation when verifying an existing version.

From a clean checkout with Chrome and public testnet access, run

```sh
npm ci
npm run beta:verify
```

The command runs full verification and a read-only live sync. It keeps the same archive that the browser consumers installed. In the resulting directory run `shasum -a 256 -c SHA256SUMS` and complete [the wallet checklist](./scripts/release/checklist.md) on that archive. Repeating the check preserves the original evidence. A different commit or digest needs a fresh output directory or a new version. The scripts never create tags, publish packages or push changes.

The release checksum always identifies the exact `.tgz` installed by the tests. Different zlib builds can produce different gzip streams from identical files. For a cross-platform comparison, `verification.json` also records the toolchain and the SHA-256 of the uncompressed tar stream. From the candidate directory, run `gzip -dc gotty-miden-*.tgz | shasum -a 256` and compare with `tarSha256`. Keep using the original archive for wallet checks.

Compare with the [recorded candidate results](./examples/README.md#current-private-candidate). For the historical 0.23.0 checksum, set a POSIX umask of `022` before a fresh checkout of the `sdk-v0.23.0` tag, then run `npm ci` and `npm run pack:sdk`.

### Browser regression on testnet

`npm run test:browser` packs the SDK, installs it into a temporary Vite app and opens it in Chrome. Set `GOTTY_SDK_TARBALL` to the verified archive to skip repacking. It checks that failed journal storage stops a payment before the wallet prompt and that canceling an open prompt discards a late signature. It also checks that declining a private disclosure or failing to save the private note file prevents spending. The browser counts and blocks any approval upload, proof or submission attempted by these checks. [Confirmed testnet transfers](./demo/README.md#sdk-030-with-private-notes-and-interrupted-submission)

Use a dedicated, funded and idle testnet sender. Supply `GOTTY_TESTNET_SIGNER_KEY` through your local test environment, `GOTTY_TESTNET_ACCOUNT_ID` as its existing Miden account ID and `GOTTY_TESTNET_RECIPIENT` as a different Miden testnet address. The signer runs in the Node test process. Set `GOTTY_CHROME_PATH` to use a specific Chromium executable, or install Google Chrome in its standard location.

In 0.6.0 the cancellation checks run against local reviews and block every proposal write. Earlier versions could leave unsigned drafts on Guardian. Guardian 0.20.0 counts drafts against the same account state and nonce even after the approval expires. Our historical fixture reached its 20-proposal limit after repeated tests on 0.5.0 and earlier. For an affected account with only expired drafts, its Guardian operator can increase the limit so the next authorized transaction can advance the nonce. [Guardian proposal admission](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/push_delta_proposal.rs#L383-L422)
