# Gotty

Send and receive USDCx on **Miden Testnet** with the EVM wallet already connected to your app.

`@gotty/miden` is a TypeScript SDK for the browser. Users sign with their wallet to create or recover a Miden account. Your app keeps its existing login.

The development tree also supports [explicit network selection and Guardian recovery](./sdk/guides/networks.md). The retained dev.12 archive and the demo are Testnet only. Mainnet is available for integration checks pending production approval.

Use [`@gotty/bridge`](./bridge/README.md) for inbound transfers. The demo’s [Fund account](./demo/README.md#fund-account) flow supports Circle xReserve and CCTP, Agglayer and Epoch on Testnet. It resumes after reload. NEAR Intents has a separate mainnet entry point.

[Run the demo](./demo/README.md#run-the-demo) · [Wallet examples](./examples/README.md) · [Agent skill](#work-with-a-coding-agent)

## Install the testnet SDK

Gotty is in private beta. Build the package from this repository with Node.js 22.13+ (22.x) or 24+.

```sh
npm ci
npm run pack:sdk
```

Copy the archive from `sdk/` to your app’s `vendor/` folder. Install it from the app root and keep it available to CI.

```sh
npm install \
  ./vendor/gotty-miden-0.24.0-dev.12.tgz
```

See the setup for [Vite](./sdk/guides/wallet.md#configure-vite) or [Next.js](./sdk/guides/wallet.md#nextjs-app-router).

## Connect a wallet

In your async click handler, use the selected wallet’s EIP-1193 `provider`, Ethereum `address` and an `AbortSignal` for that wallet. Disable repeat clicks while connecting.

```ts
const { connectMiden, fromEip1193 } =
  await import('@gotty/miden')

const wallet = fromEip1193({
  provider,
  address,
})

const session = await connectMiden({
  wallet,
  signal,
})
```

Keep one `session` per selected wallet in memory. Show `session.address` to receive payments. Reuse the session for USDCx balance reads and retries.

```ts
const { formatAmount } =
  await import('@gotty/miden')

const { balance } =
  await session.refresh()
const usdcx = formatAmount(balance)
```

On logout or wallet change, abort the signal and call `await session.close()`.

[First payment](./sdk/guides/first-payment.ts) · [Recovery](./sdk/guides/recovery.md) · [All guides](./sdk/README.md#guides)

## Work with a coding agent

With this repo checked out at `../gotty`, run the [skills CLI](https://github.com/vercel-labs/skills) from your app and choose your agent.

```sh
DISABLE_TELEMETRY=1 npx skills add \
  ../gotty --skill gotty-miden --copy
```

Or [copy the skill manually](./AGENTS.md#use-the-skill-in-another-app). In Codex, try this prompt.

> Use `$gotty-miden` to show a Miden balance next to the connected wallet. Clear it on logout or wallet switch. Test with mocks.

---

[Contributing](./CONTRIBUTING.md) · [Architecture](./ARCHITECTURE.md) · [Changelog](./CHANGELOG.md)
