# Gotty

Gotty lets a web app use its connected Ethereum wallet to open a Miden account on testnet. The user signs with the wallet they already selected in Reown, Privy or Dynamic. Guardian co-signs account operations.

## Install the testnet SDK

With read access to this repository, download the verified 0.22.0 package into your EVM app. Run the following in the app directory with GitHub CLI signed in.

```sh
mkdir -p vendor &&
  gh release download sdk-v0.22.0 --repo 0xrouss-miden/gotty \
    --pattern gotty-miden-0.22.0.tgz --dir vendor &&
  printf '%s\n' 'fc95c21bcf926f06b3b857cca9d832a5378c3d0cbe253d4e3365ab2333f70899  vendor/gotty-miden-0.22.0.tgz' \
    | shasum -a 256 -c - &&
  npm install ./vendor/gotty-miden-0.22.0.tgz
```

Commit the resulting lockfile in your app. For CI, make the verified archive available at the same path before running `npm ci`. A workflow in a different private repository needs a credential with `Contents: read` for Gotty to download the asset. [GitHub release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.22.0) · [Connect an existing wallet](./sdk/README.md#connect-an-existing-wallet) · [GitHub Actions token scope](https://docs.github.com/en/actions/concepts/security/github_token)

## Use the wallet already connected to your app

Open Miden from a user action. Pass your selected EIP-1193 provider and address, or the `signTypedData` function bound to that address. The first call returns a Miden session. Use `session.address` and `session.refresh()` to show the address and confirmed USDCx balance. Abort the session when the app changes wallets or signs out. [First balance in TypeScript](./sdk/README.md#connect-an-existing-wallet) · [Tested wallets and environments](./examples/README.md#tested-wallets-and-environments)

| To integrate | Start here |
| --- | --- |
| Reown AppKit, Privy, or Dynamic | [Reown provider](./examples/reown/host.tsx) · [Privy typed-data signer](./examples/privy/host.tsx) · [Optional Dynamic adapter](./sdk/README.md#dynamic-adapter) |
| Generate proofs on the user's device | [Choose local or remote proving and disclose who receives private data](./sdk/README.md#generate-the-transaction-proof-on-the-users-device) |
| Transfers and account state | [Read fungible balances](./sdk/README.md#read-the-accounts-fungible-balances) · [Inspect non-fungible assets](./examples/README.md#read-non-fungible-assets-in-the-wallet) · [Send a private non-fungible asset](./sdk/README.md#send-one-private-non-fungible-asset) · [Claim it](./sdk/README.md#claim-one-private-non-fungible-asset) · [Send USDCx and claim notes](./sdk/README.md#send-usdcx-and-claim-notes) · [Other fungible assets](./sdk/README.md#transfer-another-fungible-token) · [Watch balances](./sdk/README.md#watch-an-account) · [History](./sdk/README.md#read-account-history) |
| Private payments between users or apps | [Deliver a private payment](./sdk/README.md#deliver-a-private-payment) · [Claim an app payout](./sdk/README.md#claim-a-private-payout-supplied-by-an-app) · [Send several currencies in one note](./sdk/README.md#send-one-private-note-with-several-fungible-assets) · [Claim a note with several currencies](./sdk/README.md#claim-one-private-note-with-several-fungible-assets) · [Create a private swap](./sdk/README.md#create-a-private-swap-offer) |
| A Miden dapp using React’s `WalletProvider` | [Request balances with consent](./sdk/README.md#share-fungible-balances-with-usewallet) · [Public purchase and output note](./sdk/README.md#read-the-public-note-for-a-purchase) · [Pay a merchant privately](./sdk/README.md#pay-a-merchant-privately-with-usewallet) · [Claim a private payout](./sdk/README.md#claim-a-private-payout-with-usewallet) |
| Funding a public payment with a recovery block | [Send and recover USDCx](./sdk/README.md#send-a-public-payment-the-sender-can-recover) |
| Recovery on another device | [Concurrent Guardian sessions](./sdk/README.md#use-the-same-account-on-two-devices) · [Recover an operation](./sdk/README.md#recover-an-operation-after-a-reload) · [Resolve an expired Guardian candidate](./sdk/README.md#resolve-an-expired-guardian-candidate) · [Redeliver a private payment](./sdk/README.md#recover-a-private-payment-on-another-device) |

## Run the demo

Use Node.js 22.12 or later. Run these commands from the repository root.

```bash
npm ci
cp -n demo/.env.example demo/.env.local
```

Set `VITE_DYNAMIC_ENVIRONMENT_ID` in `demo/.env.local` to your public Dynamic sandbox environment ID. [Dynamic setup](./demo/README.md#dynamic-setup)

```bash
npm run dev -- --host localhost --port 5173
```

## Develop and package

| Command | Result |
| --- | --- |
| `npm test` | Builds the SDK and tests wallet signatures, account sessions, payment effects, private SWAP creation and settlement, and recovery across sessions. |
| `npm run test:dapp` | Installs the SDK archive in a local browser checkout and verifies origin permissions, duplicate requests and recovery in two wallet tabs. |
| `node --test examples/tests/*.browser.mjs` | After `npm ci --prefix examples`, checks sender backup recovery, partial browser-store failures and candidate recovery across wallet profiles in Chromium. |
| `npm run check` | Checks TypeScript across the demo, SDK and tests. |
| `npm run build` | Compiles the SDK and builds the demo for static hosting in `demo/dist/`. |
| `npm run pack:sdk` | Builds the installable SDK archive in `sdk/`. |

The 0.22 release archive was built from a fresh checkout with a POSIX umask of `022`. To reproduce the checksum, set the umask before checking out the files, then run `npm ci` and `npm run pack:sdk`.

### Browser regression on testnet

`npm run test:browser` packs the SDK, installs it into a temporary Vite app and opens it in Chrome. It checks that failed journal storage stops a payment before the wallet prompt and that canceling an open prompt discards a late signature. It also checks that declining a private disclosure or failing to save the private note file prevents spending. The browser counts and blocks any approval upload, proof or submission attempted by these checks. [Confirmed testnet transfers](./demo/README.md#sdk-030-with-private-notes-and-interrupted-submission)

Use a dedicated, funded and idle testnet sender. Supply `GOTTY_TESTNET_SIGNER_KEY` through your local test environment, `GOTTY_TESTNET_ACCOUNT_ID` as its existing Miden account ID and `GOTTY_TESTNET_RECIPIENT` as a different Miden testnet address. The signer runs in the Node test process. Set `GOTTY_CHROME_PATH` to use a specific Chromium executable, or install Google Chrome in its standard location.

In 0.6.0 the cancellation checks run against local reviews and block every proposal write. Earlier versions could leave unsigned drafts on Guardian. Guardian 0.20.0 counts drafts against the same account state and nonce even after the approval expires. Our historical fixture reached its 20-proposal limit after repeated tests on 0.5.0 and earlier. For an affected account with only expired drafts, its Guardian operator can increase the limit so the next authorized transaction can advance the nonce. [Guardian proposal admission](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/push_delta_proposal.rs#L383-L422)
