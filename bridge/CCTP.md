# Circle USDC through Arc to Miden Testnet

Use `createCctpProvider()` for inbound USDC. Pick a route from `cctpRoutes` and pass a canonical Miden Testnet account ID. The amount is the USDCx output before the Miden claim fee. Both tokens use six decimals. For one USDCx, request `1_000_000n` and keep enough source USDC for Circle’s additional fee. Source gas is paid in test ETH.

| Source | Chain ID | Circle domain | Circle USDC |
| --- | --- | --- | --- |
| Ethereum Sepolia | 11155111 | 0 | `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` |
| Base Sepolia | 84532 | 6 | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| Arbitrum Sepolia | 421614 | 3 | `0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d` |

The provider pins the Circle deployments, forwarding hook and Arc xReserve deployment. The recovery and refund address is the selected source wallet. The Arc handler fills the minted amount into the deposit call for Miden domain 10007 and issuer `0x4cbdcaffe75f0a317482224dae6436`.

## Review and sign

1. Call `quote({ route, sender, recipient, amount }, signal)`. Save the returned record under the selected account pair. Circle’s public signed fee quote is part of the record. Keep wallet signatures, keys and signed transactions out of storage and logs.
2. Call `check(record, signal)`. Show both accounts, token, network, amount, and all `details`, including fee, total, spender and expiry. The source contract’s `getFee` must match Circle’s price. Iris validates the complete burn arguments and both PRE_FINALITY and FORWARD services against the source chain.
3. Ask for explicit confirmation of each displayed action. `submit(record, 'approve', host)` approves exactly the USDC amount plus fee when needed. If the wallet edits that cap, a sufficient allowance can proceed. A lower allowance requires a new review. Check again after confirmation. `submit(record, 'deposit', host)` burns the reviewed amount. The provider checks the Arc route, issuer, balance, allowance and simulation before dispatch. The host checks wallet identity and chain and aborts on a switch or logout.
4. Circle may use a timestamp or a source block deadline. The provider requires over 30 seconds remaining after validation and storage latency. It checks the source chain and refreshes Iris validation after each save. The earlier of the source timestamp deadline and Iris’s estimate limits how long the wallet has to respond. Later estimates can only shorten that window. For Arbitrum block deadlines it uses Circle’s validation because the RPC and the contract use different block numbers.
5. In `send`, call `checkDeadline?.()` after the last wallet access check and immediately before requesting the transaction. A slow wallet or delayed inclusion can still miss the deadline. For `expired`, request a new quote and review the new terms. A pending attempt always takes priority over expiry.

## Resume without sending

Restore with `parse(saved, { sender, recipient })` using the active account pair. Use atomic compare-and-replace for every `save(next, previous)`. A local signer must await `beforeBroadcast(hash)` before sending bytes. A browser wallet can lose its reply after broadcasting. Keep the saved attempt on any ambiguous error.

Poll `check` without submitting. If `recoverHash` is set, obtain the original or sped-up transaction hash from the wallet and pass it as the third argument. The provider checks the sender, chain, target, calldata, value and confirmed receipt after the saved block. Persist the returned `transfer` before polling again. It never replaces a mined hash. An unresolved hash can be replaced by a confirmed matching call. The adapter checks the nonce when the original transaction is still visible. A missing receipt, provider outage or lost reply leaves the attempt unresolved.

Tracking matches the source `MessageSent` and Iris forwarding message, the Arc [CCTP V2 executor](https://explorer.testnet.arc.io/address/0xEdC81040756AcCfF070c21D37b265b9D0b5Ba45e?tab=contract) event and nonce, and one xReserve deposit. The xReserve attestation must match the handler, amount, recipient, issuer, token and zero fee. Only inclusion of the exact derived public P2ID note produces `delivered`, `noteId` and `block`. Claim the note separately through the Miden session.

The browser calls Circle’s sandbox Iris and testnet xReserve APIs, public EVM RPCs and the Miden Testnet RPC. These services receive the relevant public addresses, quoted terms, hashes or note ID. The provider trusts these services for their responses and relies on the contracts and Miden for attestation verification. Hosts can supply `fetch`, per-chain `transport`, `midenRpcUrl` or `getNoteBlock` through `FundingServices`.

## Verification

Run `npm run test:bridge` for offline fixtures. The [portal reference](https://github.com/0xMiden/bridge-portal/tree/31921433e04611f9f3fe8ff528bbc0e2b91097d1/src/bridge/providers/xreserve) supplies the hook vector and protocol reference under the [MIT license](./NOTICE).

Read-only checks on 2026-12-26 verified browser CORS, sandbox quotes, exact burn validation and `getFee` on all three origins. Arc returned the expected issuer, registered domain and unpaused executor and handler. Separate funded Testnet runs delivered USDCx from all three origins. Each run recovered the original Miden claim after a lost reply. The [PR verification report](https://github.com/0xrouss-miden/gotty/pull/1) lists the runs and remaining coverage gaps.
