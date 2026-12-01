# @gotty/miden-dynamic

A browser SDK for EVM wallet signatures and Guardian-backed accounts on Miden testnet.

## Install in another app

From the repository root, build the SDK and its TypeScript declarations.

```bash
npm run pack:sdk
```

In the consuming app, install the generated archive.

```bash
npm install /path/to/gotty/sdk/gotty-miden-dynamic-0.1.2.tgz
```

The package includes ESM modules and TypeScript types. Import the adapter from `@gotty/miden-dynamic/dynamic`, the wallet core from `@gotty/miden-dynamic/miden`, and the EIP-712 bridge from `@gotty/miden-dynamic/signer`. The package pins Dynamic, Guardian, and Miden as peer dependencies.

For Vite, set `build.target` to `esnext` and `worker.format` to `es`. Add `@miden-sdk/miden-sdk` to `resolve.dedupe`. Exclude `@gotty/miden-dynamic`, `@miden-sdk/miden-sdk` and `@openzeppelin/miden-multisig-client` from dependency optimization. [Demo configuration](https://github.com/0xrouss-miden/gotty/blob/main/demo/vite.config.ts)

- `src/dynamic.ts` initializes the headless SDK, resolves the active user’s embedded or verified external EVM wallet, handles the device verification link, and requests any verification needed for embedded signing. `src/signer.ts` connects Viem’s `signTypedData` to `Eip712Signer`. The Guardian SDK builds the domain and message for each signature. [Dynamic EIP-712 signing](https://www.dynamic.xyz/docs/javascript/reference/evm/sign-typed-data)
- `src/miden/wallet.ts` takes a `Signer`, the network configuration, and a function that checks whether the session is active. Call `open`, `refresh`, `prepareSend` or `prepareClaim`, `authorize` with an `AbortSignal`, and `close`. The demo uses a disposable Miden store for each session.

Guardian looks up accounts using proof of key ownership. If a key authorizes multiple accounts, the pilot selects the first ID in lexicographic order and checks that its policy requires one user signer. When creating an account, the signer commitment and Guardian key yield a reproducible seed so retries use the same account ID. After registering the signer, the client opens a v2 session in memory. Recovery loads the account state from Guardian and rescans for public notes. Refresh also fetches private notes delivered through Miden Note Transport. Guardian receives the note data when preparing a claim proposal.

Before execution, the client checks that the proposal still matches the review and the current nonce. The SDK verifies the signature and obtains the acknowledgment. The client executes, proves, and submits the transaction, then checks for the transaction ID via RPC or the exact summary in Guardian’s canonical history. If the prover fails before submission, the client checks Guardian and retries the same authorized transaction. If the submission status is unknown, the client keeps the attempt in memory for the session. On another device, Guardian’s queue and history provide the status of previous transactions.
