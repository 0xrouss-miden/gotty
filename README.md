# Gotty

Gotty connects an existing EVM signing wallet to a Miden account on testnet through Guardian.

- [Demo](./demo/) — the React app with Dynamic sign-in, transfers and note claims. The walkthrough includes [confirmed testnet transactions](./demo/README.md#testnet-evidence).
- [SDK](./sdk/) — the TypeScript client for EIP-1193 providers and typed-data signers, with an optional Dynamic adapter. It supports public and private fungible payments and can fill a private standard SWAP. [Fungible payments](./sdk/README.md#transfer-another-fungible-token) · [Private swaps](./sdk/README.md#accept-a-private-swap-offer) · [SDK plan](./sdk/PLAN.md)
- [Reown and Privy examples](./examples/) use the wallet selected by the host app to send payments, claim notes and accept private swap offers.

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
| `npm test` | Runs the SDK tests for typed signatures, session changes, account selection and token amounts. |
| `npm run check` | Checks TypeScript across the demo, SDK and tests. |
| `npm run build` | Compiles the SDK and builds the demo for static hosting in `demo/dist/`. |
| `npm run pack:sdk` | Builds the installable SDK archive in `sdk/`. |

### Browser regression on testnet

`npm run test:browser` packs the SDK, installs it into a temporary Vite app and opens it in Chrome. It checks that failed journal storage stops a payment before the wallet prompt and that canceling an open prompt discards a late signature. It also checks that declining a private disclosure or failing to save the private note file prevents spending. The browser counts and blocks any approval upload, proof or submission attempted by these checks. [Confirmed testnet transfers](./demo/README.md#sdk-030-with-private-notes-and-interrupted-submission)

Use a dedicated, funded and idle testnet sender. Supply `GOTTY_TESTNET_SIGNER_KEY` through your local test environment, `GOTTY_TESTNET_ACCOUNT_ID` as its existing Miden account ID and `GOTTY_TESTNET_RECIPIENT` as a different Miden testnet address. The signer runs in the Node test process. Set `GOTTY_CHROME_PATH` to use a specific Chromium executable, or install Google Chrome in its standard location.
