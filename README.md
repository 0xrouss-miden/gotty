# Gotty

Send and receive USDCx on **Miden Testnet** with the EVM wallet already connected to your app.

`@gotty/miden` is a TypeScript SDK for the browser. Users sign with their wallet to create or recover a Miden account. Your app keeps its existing login.

[Run the demo](./demo/README.md#run-the-demo) · [Wallet examples](./examples/README.md) · [Agent skill](#work-with-a-coding-agent)

## Install the testnet SDK

Gotty is in private beta. Build the package from this repository with Node.js 22.13+ (22.x) or 24+.

```sh
npm ci
npm run pack:sdk
```

Copy the generated `.tgz` from `sdk/` to `vendor/gotty-miden.tgz` in your app. Install it there and keep the archive available to CI.

```sh
npm install ./vendor/gotty-miden.tgz
```

See the setup for [Vite](./sdk/guides/wallet.md#configure-vite) or [Next.js](./sdk/guides/wallet.md#nextjs-app-router).

## Connect a wallet

In an async click handler, use the selected wallet’s EIP-1193 `provider`, Ethereum `address` and an `AbortSignal` for that wallet.

```ts
const {
  connectMiden,
  fromEip1193,
  formatAmount,
} = await import('@gotty/miden')

const session = await connectMiden({
  wallet: fromEip1193({
    provider,
    address,
  }),
  signal,
})

const { balance } =
  await session.refresh()
const usdcx = formatAmount(balance)
```

Show `session.address` for receiving payments and `usdcx` for the balance. On logout or wallet change, abort the signal and call `await session.close()`.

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
