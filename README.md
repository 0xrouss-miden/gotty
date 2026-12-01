# Gotty

Gotty connects an existing EVM signing wallet to a Miden account on testnet through Guardian.

- [Demo](./demo/) — the React app with Dynamic sign-in, transfers and note claims. The walkthrough includes [confirmed testnet transactions](./demo/README.md#testnet-evidence).
- [SDK](./sdk/) — the TypeScript client for EIP-1193 providers and typed-data signers, with an optional Dynamic adapter. The [SDK plan](./sdk/PLAN.md) tracks work on additional connectors.
- [Reown and Privy examples](./examples/) run the same Miden payment flow using an app-selected provider or a viem signing callback.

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

`npm run test:browser` packs the SDK, installs it into a temporary Vite app, and opens it in Chrome. It prepares a payment of one base unit, holds the wallet signature, cancels the review and releases the signature. The browser intercepts approval uploads, proving and transaction submission. The test checks that none occurred and that the same session can still refresh.

Use a dedicated, funded and idle testnet sender. Supply `GOTTY_TESTNET_SIGNER_KEY` through your local test environment, `GOTTY_TESTNET_ACCOUNT_ID` as its existing Miden account ID and `GOTTY_TESTNET_RECIPIENT` as a different Miden testnet address. The signer runs in the Node test process. Set `GOTTY_CHROME_PATH` to use a specific Chromium executable, or install Google Chrome in its standard location.
