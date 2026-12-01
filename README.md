# Gotty

Gotty connects an existing EVM signing wallet to a Miden account on testnet through Guardian.

- [Demo](./demo/) — the React app with Dynamic sign-in, transfers and note claims. The walkthrough includes [confirmed testnet transactions](./demo/README.md#testnet-evidence).
- [SDK](./sdk/) — the TypeScript client for EIP-1193 providers and typed-data signers, with an optional Dynamic adapter. The [SDK plan](./sdk/PLAN.md) tracks work on additional connectors.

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
