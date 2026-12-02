# Gotty

Gotty connects an existing EVM signing wallet to a Miden account on testnet through Guardian.

- [Demo](./demo/) — the React app with Dynamic sign-in, transfers and note claims. The walkthrough includes [confirmed testnet transactions](./demo/README.md#testnet-evidence).
- [SDK](./sdk/) — the TypeScript client for EIP-1193 providers and typed-data signers, with an optional Dynamic adapter. Apps can read account state, send or claim fungible tokens, create or fill a private standard SWAP, and recover the return on another device. [Fungible payments](./sdk/README.md#transfer-another-fungible-token) · [Private swaps](./sdk/README.md#create-a-private-swap-offer) · [Private payouts](./sdk/README.md#claim-a-private-payout-supplied-by-an-app) · [SDK plan](./sdk/PLAN.md)
- [Reown and Privy examples](./examples/) use the wallet already selected in the app. A checkout on a second origin can request a public payment, ask the user to fill a private SWAP offer, deliver a private payout for the user to claim, or collect a private payment and recover its original note after a reload. A merchant using Miden’s React `WalletProvider` can request a public payment, recover its invoice after a reload and read its original output note, even after the recipient claims it. [Read the public note for a purchase](./sdk/README.md#read-the-public-note-for-a-purchase) · [React WalletProvider checkout](./examples/README.md#use-the-miden-react-walletprovider-for-a-public-purchase) · [Public payment](./examples/README.md#request-a-payment-from-a-separate-checkout) · [Private marketplace](./examples/README.md#accept-a-funded-private-swap-from-the-checkout) · [Claim a payout](./examples/README.md#claim-a-private-payout-from-the-checkout) · [Pay a merchant privately](./examples/README.md#pay-a-merchant-privately-and-deliver-its-note)

## Install the testnet SDK

With read access to this repository, download the verified 0.13.0 package into your EVM app. Run the following in the app directory with GitHub CLI signed in.

```sh
mkdir -p vendor &&
  gh release download sdk-v0.13.0 --repo 0xrouss-miden/gotty \
    --pattern gotty-miden-0.13.0.tgz --dir vendor &&
  printf '%s\n' '80b13a5dfcf138856032dc992aefe43f0599aea7a083d2f2de1d6ef011dfccca  vendor/gotty-miden-0.13.0.tgz' \
    | shasum -a 256 -c - &&
  npm install ./vendor/gotty-miden-0.13.0.tgz
```

Commit the resulting lockfile in your app. For CI, make the verified archive available at the same path before running `npm ci`. A workflow in a different private repository needs a credential with `Contents: read` for Gotty to download the asset. [GitHub release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.13.0) · [Connect an existing wallet](./sdk/README.md#connect-an-existing-wallet) · [GitHub Actions token scope](https://docs.github.com/en/actions/concepts/security/github_token)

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
| `npm run check` | Checks TypeScript across the demo, SDK and tests. |
| `npm run build` | Compiles the SDK and builds the demo for static hosting in `demo/dist/`. |
| `npm run pack:sdk` | Builds the installable SDK archive in `sdk/`. |

### Browser regression on testnet

`npm run test:browser` packs the SDK, installs it into a temporary Vite app and opens it in Chrome. It checks that failed journal storage stops a payment before the wallet prompt and that canceling an open prompt discards a late signature. It also checks that declining a private disclosure or failing to save the private note file prevents spending. The browser counts and blocks any approval upload, proof or submission attempted by these checks. [Confirmed testnet transfers](./demo/README.md#sdk-030-with-private-notes-and-interrupted-submission)

Use a dedicated, funded and idle testnet sender. Supply `GOTTY_TESTNET_SIGNER_KEY` through your local test environment, `GOTTY_TESTNET_ACCOUNT_ID` as its existing Miden account ID and `GOTTY_TESTNET_RECIPIENT` as a different Miden testnet address. The signer runs in the Node test process. Set `GOTTY_CHROME_PATH` to use a specific Chromium executable, or install Google Chrome in its standard location.

In 0.6.0 the cancellation checks run against local reviews and block every proposal write. Earlier versions could leave unsigned drafts on Guardian. Guardian 0.20.0 counts drafts against the same account state and nonce even after the approval expires. Our historical fixture reached its 20-proposal limit after repeated tests on 0.5.0 and earlier. For an affected account with only expired drafts, its Guardian operator can increase the limit so the next authorized transaction can advance the nonce. [Guardian proposal admission](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/crates/server/src/services/push_delta_proposal.rs#L383-L422)
