# Epoch Fast on Sepolia

Choose a route from `epochRoutes` and call `await fundingProvider(route.id)` for wallet-paid deposits to Miden Testnet. The four receive routes follow [the portal’s testnet token connections](https://github.com/0xMiden/bridge-portal/blob/31921433e04611f9f3fe8ff528bbc0e2b91097d1/src/config/wallet-config/token-connections.json). Each mock ERC-20 has 18 decimals on Sepolia. Its Miden faucet has six. Epoch test USDC and Circle USDCx have different issuers.

| Sepolia token | Miden Testnet faucet |
| --- | --- |
| USDC | `0x5b043dcb48d5721106f7a1ceb2b804` |
| DAI | `0xd41499b8f142ad9119fd9da357a3b2` |
| USDT | `0x0ead4362a745e7d1790d75ea779611` |
| WBTC | `0x1b22d80328f58c5171f67a85f170a3` |

## Review and deposit

1. Call `quote({ route: route.id, sender, recipient: session.id, amount }, signal)`. Pass an integer in Sepolia base units. For one test token, pass `10n ** 18n`. The allocator may have no quote for a particular token or amount. Never substitute another faucet.
2. Persist the returned record under the selected account pair. Use `check(record, signal)` to display the current action and details. Show the token contract, destination issuer, both accounts, amount and minimum payout. Fees are included in the quoted output. The wallet also needs Sepolia ETH for gas.
3. On explicit confirmation, call `submit(record, step, host)` for that step only. A past refund can leave an empty lock in withdrawal mode. The `disable` step asks the wallet to cancel that withdrawal before a new deposit. It costs Sepolia gas. A nonzero locked balance blocks this action. After confirmation, check the current allowance again. Reset a partial allowance to zero, then approve the exact amount. An existing sufficient allowance skips both steps. Deposit only after reviewing a live quote. Quotes expire within 60 seconds on either the device or the Sepolia block clock. A new review can use a confirmed allowance.
4. After the deposit confirms, `allocate` submits that registered intent to Epoch. This separate confirmation makes it possible to continue after a reload between deposit and allocation. It makes no wallet request. An accepted allocation still needs solver settlement.

The adapter follows the Epoch intents SDK 2.2.0 wallet-paid flow. It uses Epoch Commons SDK 2.1.0 to hash the EIP-712 mandate, including the reviewed payout floor, Miden recipient and faucet. The wallet registers that hash through `depositERC20AndRegister`. The allocator checks the registration onchain, so the request carries `sponsorSignature: "0x"`. Gasless account upgrades, relay signatures and allocator-provided transaction bundles are unsupported.

## Resume and recover

After reconnecting, call `parse(saved, { sender, recipient: session.id })` and resume with read-only checks. Persist a changed `status.transfer` with the same compare-and-replace operation used by the host’s `save`. Keep the record private. Never retry a wallet request or allocation automatically.

If the Sepolia RPC is offline, `provider.evidence(record).details` still lists the saved recovery and refund hashes. Use `check` to confirm the outcome once the RPC is available.

The Compact lifetime starts at the earlier of the device time and the latest Sepolia block time. If they differ by 60 seconds or more, check the device clock and Sepolia connection before requesting another quote. A saved quote cannot fund a deposit before its start time on either clock.

If the device clock moves behind the original quote time, the provider pauses new funding and allocation. It can still save a returned transaction hash, track the deposit and check withdrawal eligibility using Sepolia time.

- A missing deposit hash can be recovered from a unique matching Compact registration in the first 1,000 blocks after the checkpoint. When `recoverHash` is set, the host may also pass the original or sped-up confirmed transaction hash to `check(record, signal, hash)`. The adapter verifies its sender, destination, input, value, receipt and block.
- A lost allocation response leaves the original sponsor and nonce available for status checks. A successful Miden transaction reported by Epoch yields `settled`. This does not identify a particular note. Never infer a claim from the amount or provider status.
- After the intent expires on Sepolia, `recover` starts the Compact withdrawal delay. Once the contract permits withdrawal, `withdraw` returns the exact locked amount to the original wallet. Each transaction needs separate consent. The adapter verifies the refund event. It can recover a saved deposit during an allocator outage. A shared lock or mismatched balance requires checking the original activity before proceeding.

If the wallet closed during a recovery or refund request, first check its activity. Supply the original hash or a confirmed speed-up when available. If no transaction is visible on the network and the entire deposit remains locked, `resumeRecovery` can clear a canceled withdrawal request after separate user confirmation. It leaves the original deposit in place and never sends a transaction.

Browser requests use the Sepolia RPC and `https://testnet-dev.epochprotocol.xyz`. Allow both origins in the app’s `connect-src` policy. The allocator receives the public sponsor, Miden recipient, token, amount and intent details. New funding requires a healthy service that matches the pinned Sepolia contracts and lock configuration. No endpoint, spender, transaction bundle or signature is loaded from storage.
