# Gotty demo

A reference app for connecting an EVM wallet to a Miden account. Sign in with email to use a Dynamic embedded wallet, or sign in with a wallet you already use. The demo sends USDCx and other fungible tokens in public or private P2ID notes. It claims single-token P2ID and P2IDE notes and shows the native fee for each payment. Transactions require the user's ECDSA signature and authorization from Guardian.

## Run the demo

From the Gotty repository root, use Node.js 22.13 or later on the 22.x line, or Node.js 24 or later.

```sh
npm ci
cp -n demo/.env.example demo/.env.local
```

Set `VITE_DYNAMIC_ENVIRONMENT_ID` in `demo/.env.local` to the public ID of your [Dynamic sandbox](#dynamic-setup). Start the app and open [localhost:5173](http://localhost:5173).

```sh
npm run dev -- --host localhost --port 5173
```

The demo always uses Miden Testnet. To select a different Testnet Guardian, set `VITE_GUARDIAN_URL` and `VITE_GUARDIAN_COMMITMENT` together in `demo/.env.local`. Verify the operator’s public ECDSA commitment independently. All `VITE_` values are public. Changing these settings only selects the service for the next connection. Existing accounts need the [SDK’s Guardian change procedure](../sdk/guides/networks.md#change-guardian) to move their state and notes.

Once Dynamic has selected an EVM wallet, choose **This browser** under **Transaction proving** to generate proofs on the device, or use the default **Remote prover** to send the witness to the displayed service. Connect to Miden with that choice. [What each service receives](../sdk/guides/wallet.md#generate-the-transaction-proof-on-the-users-device)

After recovery, open a **Confirmed activity** row to see its full **Note ID**. Compare it with the sender’s note ID to distinguish payments for the same amount. The send and claim have separate transaction IDs. Use the original receipts to check their blocks and transaction links.

## Fund account

Use HTTPS or localhost with Web Locks and local storage. Sign in with the EVM wallet holding the source funds. Choose **Fund account**. Deposits publicly link your source wallet to your Miden account.

| Choose | Source funds | Received on Miden Testnet |
| --- | --- | --- |
| Circle xReserve | Arc Testnet USDC | USDCx |
| Circle CCTP | USDC on Ethereum Sepolia, Base Sepolia or Arbitrum Sepolia | USDCx through Arc |
| Agglayer | Sepolia ETH or test USDC | ETH or USDC with eight decimals |
| Epoch | Sepolia test USDC, DAI, USDT or WBTC | A quoted amount of the corresponding asset |

For an empty account start with Circle. Get test USDC from the [Circle faucet](https://faucet.circle.com/) using the address under **Your account**. Keep USDC for Arc gas or ETH for gas on the other networks. Miden claim fees use USDCx. The Sepolia test tokens and their Miden issuers differ across providers.

1. Choose a funding route and enter the amount. Select **Review deposit**. Check both accounts, the token, any fee, quote expiry and the expected amount. A provider may have no quote for your amount.
2. Confirm each requested step separately. A token may require resetting an allowance and approving the exact spend. External wallets may ask to switch networks. Embedded wallets show gas before signing and may require Dynamic verification. Save the original transaction hashes.
3. For Epoch, choose **Submit to Epoch** after registration. If an intent expires with funds still locked, the demo can start the withdrawal delay and then withdraw back to the original wallet. Each step needs your confirmation.
4. For Circle and Agglayer, **Review claim** appears once the exact public note arrives. Check the issuer, amount and Miden fee, then choose **Authorize with wallet**. After confirmation, **Done** clears the tracked transfer. For Epoch, verify the reported Miden transaction and use **Notes to claim** separately. Ordinary non-USDCx claims show whole base units.

If the MetaMask extension denies account access after adding a network, choose **Review wallet access** and select the original account. This only requests account access. Check the network and amount before approving the transaction separately. If the wallet does not support permission requests, reconnect the account in the wallet.

For WalletConnect or a mobile MetaMask pairing, enable the source network in Dynamic and approve the selected account and transaction requests on that network when pairing. The demo selects the paired network through Dynamic and checks access again before each transaction. If a permission is missing, reconnect and review the pairing.

For an embedded wallet, finish any pending transactions on the source network first. If a Circle or Epoch quote expires during gas review or verification, choose **New quote** and review the updated terms. If another transaction changes the wallet’s next nonce during gas review or signing, the demo stops. When the original action is available again, review the new gas estimate before signing. If a hash was already saved, check that transaction first.

Disconnecting stops the demo from waiting for network and account checks. If a transaction prompt has already opened, finish it in your wallet. The demo keeps the deposit in place so it can save a late reply. If the prompt closed without a reply, reload the tab that opened it and check the original transfer.

After a reload, reconnect the same wallet and Miden account. **View deposit** resumes one saved transfer per account pair. **Check status** only reads the original attempt. The demo can recover a missing Arc or Epoch hash from a matching event. To replace a saved hash automatically, it must also verify the original sender and nonce. When prompted, paste the original confirmed source hash or the confirmed hash of a wallet speed-up. A timeout or missing reply leaves the attempt pending. Never send a replacement solely because the wallet stopped responding.

If you cancel during the final block check, wallet verification takes too long or the block check fails, the [SDK can identify a claim that stopped before signing](../sdk/guides/recovery.md). Open **View deposit** and choose **Review claim** again when available. If a signature might already exist, the demo keeps the note reserved and checks the original attempt, including after **Resume signed approval**.

If another app claimed the exact note, the demo hides the claim action when it finds that claim in recent Miden history. Check the transaction and block in the app that signed it. Older claims can fall outside the recent history window.

If a wallet request was canceled during a reload or a note was claimed on another device, use **Archive transfer** and **Confirm archive** to free the active slot. Finish any wallet prompt in another tab first. The original transfer can still complete. Check the original wallet before starting another deposit. Select **Resume** on the saved transfer in **Fund account** to track it again. A restored Arc deposit or one matching an archived amount needs the original transaction hash from your wallet if the demo has no saved hash.

You can also archive an Epoch deposit before submitting it to the solver or during withdrawal. Archiving preserves the transaction hashes and leaves the Sepolia lock and its deadlines unchanged. If a withdrawal request is missing, resume the deposit to check it again. Choose **I confirmed cancellation** only after you confirm that the wallet canceled the request.

If you claim a deposit from **Notes to claim**, the demo saves the original claim even if you already archived the deposit. Closing Dynamic verification before signing lets you review the claim again. After a lost reply, resume the original deposit to check that claim. The reservation survives a reload or a new deposit.

If proving stopped before a transaction ID was saved, [check the interrupted claim](#checking-an-interrupted-claim). After an owner-approved abandonment, reconnect in the browser that saved the candidate checkpoint. **Check status** asks Guardian and Miden about the original candidate. **Review new claim** checks again and verifies the deposit before opening a new review. You still choose whether to authorize it.

If a different note has the same issuer and amount as an unfinished deposit, the demo reserves that note during its first claim. After that claim expires, is replaced or has a confirmed abandonment, you can review it again from **Notes to claim**. If the bridge has since identified that exact note as the deposit, resume it in **Fund account** instead.

If funding fails to load, the rest of the wallet stays available. Finish any open wallet prompts before reloading. Reconnect with the same account to check your saved transfer.

If **View deposit** says this version cannot read a transfer, save the original transaction details from your wallet. **Confirm archive** preserves the original data in this browser and frees the active slot. After an upgrade, **Fund account** checks those archives again. **Resume** appears only for records this version can read for the selected wallet and Miden account. Unrelated public notes remain available to claim.

The [bridge package](../bridge/README.md) calls public RPCs and the selected provider’s Testnet services. The demo stores route, addresses, amounts, quote, transaction checkpoints, delivered note ID and claim handle locally. Keep these records private. Changing browser profiles, devices or origins or clearing site data loses access to this recovery record. NEAR Intents requires mainnet and stays outside this Testnet demo.

## Dynamic setup

Set `VITE_DYNAMIC_ENVIRONMENT_ID` in `demo/.env.local` to the public sandbox environment ID. In the Dynamic Console, enable **Email OTP**, **Embedded Wallets (WaaS)**, and EVM under **Chains & Networks**. Allow `http://localhost:5173` as an origin and add the demo’s HTTPS origin if you deploy it. Configure the step-up rules for `wallet:sign` and the device registration settings you want to test. In the Login/User Profile settings, keep the email and any [additional user information](https://www.dynamic.xyz/docs/react/users/information-capture) optional. The demo has no form for these fields, so a required email stops everyone who signs in with a wallet. [Dynamic quickstart](https://www.dynamic.xyz/docs/javascript/reference/react-quickstart) · [EVM setup](https://www.dynamic.xyz/docs/javascript/reference/evm/adding-evm-extensions) · [Device registration](https://www.dynamic.xyz/docs/javascript/authentication-methods/device-registration) · [Step-up authentication](https://www.dynamic.xyz/docs/javascript/authentication-methods/step-up-auth/overview)

If you see **Finish signing in**, choose **Verify sign-in**. If both methods are registered, choose **Authenticator app** or **Passkey**. Dynamic can require [session MFA](https://www.dynamic.xyz/docs/javascript/authentication-methods/mfa/session-mfa) after an email code, even when enrollment is optional. The demo requests no wallet signature at this step. It waits for you to choose **Connect to Miden**. If Dynamic asks you to sign in again during a connection, the demo closes the previous wallet prompt.

After email sign-in, **Connect to Miden** reads the latest Dynamic profile before checking whether an embedded wallet already exists. This keeps the current session intact and picks up wallets created in another tab. If you finished a required profile step or saved your recovery codes elsewhere, connect again to recheck that step. If the profile cannot be verified, the demo stops before creating a wallet or asking for a signature. **Check device verification** still refreshes the sign-in, and wallet signatures still follow the sandbox’s verification rules.

**Sign in with a wallet** lists detected EVM wallets and supported mobile options. Add a WalletConnect project ID in the Dynamic Console to allow pairing on the project's enabled EVM networks. The Miden signer requires an EVM account that supports ECDSA EIP-712 signatures. Browser wallets sign from their active network. Use the same signing address to recover the same Miden account. [External wallets](https://www.dynamic.xyz/docs/javascript/building-ui/connecting-external-wallets) · [WalletConnect setup](https://www.dynamic.xyz/docs/javascript/reference/wallets/walletconnect-integration)

The demo runs at `http://localhost:5173`. `npm run build` generates `demo/dist/` for static HTTPS hosting. Serve WASM files with the `application/wasm` content type. `VITE_` variables are bundled into the app and are public.

| Dependency | Version or service |
| --- | --- |
| Dynamic JavaScript SDK | `@dynamic-labs-sdk/client`, `evm`, and `react-hooks` 1.53.0 |
| Guardian SDK and server | SDK 0.22.0, stable 0.20.x, 0.21.x or 0.22.x server with v2 sessions at `https://guardian-testnet.openzeppelin.com` |
| Miden SDK | `@miden-sdk/miden-sdk` 0.19.2 |
| RPC and remote prover | `https://rpc.testnet.miden.io`, `https://tx-prover.testnet.miden.io` |
| Note Transport | `https://transport.testnet.miden.io` |
| Faucet and explorer | `https://faucet.testnet.miden.io`, `https://testnet.midenscan.com` |
| Test USDCx | Issuer `0x4cbdcaffe75f0a317482224dae6436`, six decimal places |

The client checks Guardian’s environment, release line, and session protocol. Miden verifies the native asset issuer during sync. [Guardian compatibility and testnet sync](../sdk/guides/wallet.md#upgrade-from-0230) · [Miden Testnet services](https://status.testnet.miden.io/)

### Pair an authenticator in a private sandbox

The private setup screen is off by default. To include it, set `VITE_DYNAMIC_AUTHENTICATOR_SETUP=true` when building the demo. The screen is available to signed-in email users only when Dynamic reports a sandbox with authenticator apps enabled. The flag does not change project settings.

1. On **Connect your Miden account**, choose **Set up authenticator**. The demo checks existing methods before offering setup. Confirm the test email in the dialog. Setup cannot replace or remove a method.
2. Stop screen sharing. Select **Show pairing QR code** only if you want to pair this account. If Dynamic requires [email verification to link a credential](https://www.dynamic.xyz/docs/javascript/authentication-methods/step-up-auth/overview), choose **Send email code** and then **Verify email and show QR code**. This check is limited to pairing.
3. Scan the QR code with your authenticator app and enter its current code in **Verify pairing**. Pairing may affect future sign-ins and signatures. Closing the dialog cannot undo a request that reached Dynamic.
4. If Dynamic asks for recovery-code acknowledgment, choose **View recovery codes**, store the codes privately, then choose **I saved my recovery codes**. Keep the QR image and all codes out of screenshots, chat and test records. If a response is interrupted, reopen setup to check the account before trying again.
5. Close setup and choose **Connect to Miden**. Record which verification method Dynamic requests for the signature. Enrollment alone leaves the signing check open.

[Dynamic authenticator setup](https://www.dynamic.xyz/docs/javascript/authentication-methods/mfa/totp) · [Recovery codes](https://www.dynamic.xyz/docs/javascript/authentication-methods/mfa/recovery-codes)

### Check signing verification

On 14 December 2026 the pilot sandbox started with MFA enabled and signing verification optional. After the interrupted claim, we enabled **Account Security → Protected Actions → Wallet Sign** in Sandbox. The console and the public SDK settings then agreed on `wallet.waas.sign.required: true`. The minimum API version was already `2026_04_01`. Authenticator apps remain enabled and enrollment remains optional.

A signing challenge can use email for someone without an enrolled authenticator. To verify a second factor, use an embedded test wallet with an enrolled authenticator app. The console administrator’s email check and the app’s login code do not establish signing MFA. [Dynamic signing scopes](https://www.dynamic.xyz/docs/auth/step-up-auth) · [Authenticator apps](https://www.dynamic.xyz/docs/javascript/authentication-methods/mfa/totp)

When Dynamic asks for consecutive authenticator codes, use each code once. The same digits can remain on your phone after a successful check. The demo estimates the next change from the previous submission time and the [standard 30-second interval](https://www.rfc-editor.org/rfc/rfc6238.html#section-5.2). If your phone shows a new code sooner, choose **My code has changed**. This opens the input without submitting anything. If the digits have not changed when the countdown ends, wait for the app. Dynamic still verifies every requested code.

1. Keep any interrupted claim open in its original tab. Open the demo in a fresh tab after the policy change. Sign in with the same test account if prompted. Complete **Verify sign-in** if shown. The demo excludes this check from the signing prompt count.
2. Choose **Connect to Miden**. If the account opens without a challenge, go to step 3. If **Verify with Dynamic** appears, record the purpose and method, close the prompt and confirm that the connection stops. Record the canceled prompt separately. Only after canceling, connect again and complete any verification in the demo. Keep all codes private.
3. While connected, open **Pilot diagnostics** and record **Signing verification prompts**, including zero. The count resets when the demo starts identifying the signer for each connection attempt. A recent verification can cover several signatures. No payment is needed for this check.
4. Resolve any [interrupted claim](#checking-an-interrupted-claim) before a new spending test. Record the method requested for the spending signature separately. On 15 December 2026 the tester confirmed an email code for the original claim. On a [separate payment](../examples/VERIFICATION.md#phone-rejection-retry-and-authenticator-claim) the tester used the authenticator app for three recovery signatures and the claim itself.

## Acceptance walkthrough

1. Sign in with a test email address and verify the one-time code, or select **Sign in with a wallet**, connect an EVM wallet, and approve the sign-in message in it. If Dynamic asks you to register the device, open its verification link in the same browser and return to the demo.
2. Complete **Verify sign-in** if shown. Select **Connect to Miden** and wait for a fresh authenticator code if the app asks again. Record the EVM and Miden addresses shown under **Your account**.
3. Open **Receive**, copy the Miden address, and request tokens from the faucet. After the faucet confirms the transaction, select **Refresh**. Select **Claim** on the note, review the fee, and authorize with your wallet. Wait for confirmation and verify your balance.
4. Use a separate account you control as the recipient. Record the opening balance of the funded sender. Check the recipient, USDCx issuer, fee and public visibility, then send **0.01 test USDCx** once. Under **Saved operations on this device**, wait for the inclusion block and check the transaction in Midenscan. Choose **Download operation handle** for this send. Keep the handle with the transaction ID and expiry private. The recipient can check the note without claiming it.
5. On a second physical device, use a clean browser and the same login and signing address as in step 1. Complete any sign-in and connection prompts. Compare the EVM and Miden addresses. Transfer the saved handle privately. Under **Recover an expired Guardian candidate**, load it in **Operation handle or candidate checkpoint** and choose **Inspect candidate**. Inspection is read-only even for a settled operation. Stop if asked to approve a spend or request abandonment.
6. Match the original proposal, transaction ID and block. Compare **Confirmed activity**, the note ID and the sender's balance across devices. Require exactly one payment and one fee. If a reply was lost, check the original handle again. Record any unresolved result. A fresh profile on the same machine counts only as a rehearsal.

Run cancellation, network interruption and logout tests separately from this [first-payment trial](../trials/first-payment/README.md). After a canceled review the balance and activity should be unchanged. After a network interruption, select **Refresh** and reconcile the original operation. To check isolation, sign out and select a different wallet.

To pay with another token, select its issuer under **Available balance**, then open **Send**. Enter the amount in whole base units. Check the issuer and the separate USDCx fee in the review.

For a private transfer, choose whether to use Note Transport, which stores the note without encryption. If you do, keep the page open. The demo delivers the note once the payment confirms, and a wallet that uses the same service finds it the next time it syncs. **Deliver note** under **Confirmed activity** does the same for an earlier payment. To keep the details out of Note Transport, select **Download note file** there and send the file through your chosen private channel. **Show earlier activity** brings up older payments.

A delivered payment shows the date of its last delivery. Only this browser remembers it, so another device still offers **Deliver note**. **Deliver again** does not send another payment. It matters only once the service has deleted the note, by default 30 days after the first delivery. The service then stores a new copy, also without encryption.

Once the demo finds the recipient's claim, **Claimed by the recipient** replaces the delivery date and button. It looks for claims when the account opens, after each action and when you return to the page. Each pass checks up to ten private payments on screen without a known claim. The next pass continues where the previous one ended. A failed lookup leaves that note for a future pass and lets the others proceed. Miden's node receives a prefix of each note's nullifier. This browser remembers the claims it finds. You can still download the note file for your records.

A recipient with a file opens **Receive**, selects it, confirms the expected token issuer and selects **Verify and import**. They can then review and authorize the claim. Older USDCx note files can use the native issuer shown in the form.

Record **Pilot diagnostics** while connected. A disconnect hides the panel. A new connection resets the signing prompt count and the latest proof and submission times when signer identification starts.

**Time to first receipt** includes sign-in if started here, wallet prompts and pauses before the app sees a receipt. **Account recovery** starts at Guardian lookup and includes any time waiting for verification from that point. Use **Last proof stage** and **Last submission stage** to investigate a slow transaction. These intervals can include network and storage work. The panel also records proof mode, signatures, authorization requests and errors by stage.

### Checking an interrupted claim

On 14 December 2026 a live embedded-wallet claim failed during submission. Guardian still held the candidate after the approval expired. A later owner-approved claim of the same note confirmed once. [Candidate evidence](../examples/VERIFICATION.md#development-build-0240-dev3)

1. Choose **Refresh**. Check the last synced block, the approval deadline and **Saved operations on this device**. A closed signing window alone cannot tell you whether a transaction landed.
2. On the original operation, choose **Select for candidate recovery**, then **Inspect candidate**. A transaction matching the original ID and block settles the claim. If the result is uncertain, preserve the operation handle and check again. Avoid another payment or claim.
3. Only the owner should decide on abandonment. Check for dependent operations on every device first. Guardian may retain or discard them. If inspection shows the exact eligible candidate and you accept that risk, check the consent box, choose **Request abandonment with owner wallet** and authorize once.
4. Keep the saved checkpoint. Use **Download candidate checkpoint** to back it up. Choose **Check candidate status** until Guardian gives a definite result. If the transaction landed, stop. If Guardian confirms abandonment, refresh and verify the account is unblocked and the original note is still available before reviewing a new claim.

If the account advances while you are reviewing a candidate, the panel retires the old inspection and consent. Use **Inspect candidate** or **Check candidate status** to read the current result. A newer account nonce alone cannot tell you which transaction landed.

The demo reuses verified receipts while the same Miden session stays open. It checks the proposal, transaction ID and block against the saved operation before reusing a receipt. Returning to the page checks operations that still lack an exact receipt.

## Testnet evidence

### SDK 0.4.0 with a second fungible token

On December 2, 2026, a dedicated testnet faucet issued 1,500 base units to the first of two existing Guardian accounts. The faucet ID was `0xe6fd88960759c91135fccf4cd13e3f`. A standalone app used the EIP-1193 and typed-data entries of the packaged SDK in separate Chrome profiles. [Faucet mint, block 1629065](https://testnet.midenscan.com/tx/0x52556239ce3ad85d570bbd70b5f817836259a0ed5f00a817a598579925c966c8)

| Action | Account | Token balance after, base units | USDCx balance after | Confirmation |
| --- | --- | ---: | ---: | --- |
| Claim the 1,500 issued units | Sender | 1,500 | 9.124496 | [Block 1629130](https://testnet.midenscan.com/tx/0x9236a0437886d7e6a9a2568b09e50e8e006b4ff48ad381a0beb427f342426eec) |
| Send 375 in a private note | Sender | 1,125 | 9.124370 | [Block 1629148](https://testnet.midenscan.com/tx/0x727ce805db5b6c6ff6609f0c37d40eb5a6d5a77b87bb93f879329458f7877ad7) |
| Import and claim the private note | Recipient | 375 | 0.874622 | [Block 1629167](https://testnet.midenscan.com/tx/0x244e5a83ce2bc017bd96cbc4e7bdb266452c72b23418f553e5736ef4afce60ea) |
| Return 125 in a public note | Recipient | 250 | 0.874496 | [Block 1629181](https://testnet.midenscan.com/tx/0xdb9890a6e391c82eb679a40311e2778cdac240b93579ba1d64976edce84cadae) |
| Discover and claim the public note | Sender | 1,250 | 9.124244 | [Block 1629198](https://testnet.midenscan.com/tx/0x6745a74a7a2a12b8a269d53203056cff3285e6c61f0cd1a9b5104bb4454ca953) |

Each review showed the payment in the issued token and a fee of 0.000126 USDCx. Each account's subsequent balances matched those amounts. The default USDCx inbox omitted the new token. Enabling discovery for the faucet surfaced its note and canonical issuer ID. The recipient rejected the private file when expecting USDCx, imported it twice with the correct issuer and saw one claimable note. After the claim, importing the same file returned `consumed`. [SDK integration guide](../sdk/guides/payments.md#transfer-another-fungible-token)

After installing the final archive in the host app, two fresh browser profiles recovered the same accounts. Across both profiles, the SDK read all five saved operation receipts and the final balances of 1,250 and 250 base units. Neither wallet received a transaction signature request during recovery.

### SDK 0.3.0 with private notes and interrupted submission

Two test accounts using Guardian 0.20.0 exchanged private P2ID notes on December 2, 2026. A separate Vite app installed the SDK archive with its Miden and Guardian peers. It connected the test keys through `signTypedData` and EIP-1193 in separate Chrome profiles.

| Payment | Sender balance after send | Recipient balance after claim | Confirmations |
| --- | ---: | ---: | --- |
| 1 USDCx | 8.999748 | 0.999874 | [Send, block 1615333](https://testnet.midenscan.com/tx/0x0600e265cc5b573c861f9c530f8c4284662fbac1cb1433a08ac33d60071e2775) · [Claim, block 1615378](https://testnet.midenscan.com/tx/0xf1f14edfa5a29f98dba2b61c91c8f1afb00b2692358702c520a46de6c92e3d40) |
| 0.125 USDCx returned | 0.874748 | 9.124622 | [Send, block 1615453](https://testnet.midenscan.com/tx/0x50e281a11e17fe8fcc73107bbd050eda5818b3f1bb4bd5c08a14e216df5d4c06) · [Claim, block 1615474](https://testnet.midenscan.com/tx/0x08f95d95872c434e9f340ea42f3f3c0c02653928e8a3c7cb6517b7a9f1362836) |

Each send saved the original private note file before requesting the EVM transaction signature. The recipient imported that file and its note ID in a fresh store, checked the amount, and claimed it. Reimporting the file returned `consumed`. The fee for each send and each claim was 0.000126 USDCx.

For the return payment, the browser fixture forwarded the signed submission to the real node and discarded its successful HTTP response. The app saw a network failure. A new browser profile opened the same account, restored its saved operation and found the original transaction in block 1615453. Recovery requested zero transaction signatures. Two single-entry history pages contained consecutive nonces and exactly one output with the payment's note ID. The recipient then claimed that note in block 1615474. [Public SDK and recovery contract](../sdk/guides/recovery.md#recover-an-operation-after-a-reload)

### SDK 0.2.1 with two active sessions

A standalone Vite app installed the private SDK archive. Two isolated Chrome profiles opened the milestone 1 sender simultaneously in this app. One used an EIP-1193 provider with the sender as its second exposed account. The other used a typed-data callback. Both recovered `mtst1azu76ke4ecs2zqt0wzmyu4926uflh242`, **8.999748 USDCx** and canonical nonce **2**. The EVM wallet signed two different delegated public keys. Guardian acknowledged logout for the first profile while a balance refresh was still blocked. The second refreshed again with the same balance and nonce and zero additional EVM prompts.

The browser fixture held a testnet transaction signature until the app canceled the review. The previous pilot attempted an approval upload, which the fixture intercepted before transmission. Version 0.2.1 made zero upload attempts. Two separate fault-injection checks advanced the local clock into the grant expiry margin and supplied a Guardian `session_revoked` response. Both ended the Miden session with the corresponding typed reason, left the host login active, and requested zero additional wallet signatures. [Runnable cancellation check](../CONTRIBUTING.md#browser-regression-on-testnet) · [Session API](../sdk/guides/wallet.md#use-the-same-account-on-two-devices)

The production demo also signed in to the Dynamic sandbox with an injected EIP-6963 test wallet. After a controlled revocation response, it displayed a reconnect action without requesting a signature. Selecting **Reconnect to Miden** recovered the same account and balance. Sign-out then cleared the account and its local Miden database.

### SDK 0.2.0 with existing EVM wallets

An independent Vite app installed the private 0.2.0 archive with npm. The app ran with only the common SDK peers and its Vite toolchain. With a fresh Chrome profile for each connection, an EIP-1193 provider and a viem signing callback both recovered the milestone 1 sender at `mtst1azu76ke4ecs2zqt0wzmyu4926uflh242` with **8.999748 USDCx**. The callback also recovered the recipient with **0.999874 USDCx**. Both accounts returned the same previously confirmed payment note in their respective histories. Ending the host session or disconnecting the provider invalidated the session and released its Miden store. [Original payment note](https://testnet.midenscan.com/note/0x3c0a9040f888b66f9948a0c49d861235b5ac3de960498e44fadeae5c10c5057c)

The production demo also signed in to the Dynamic sandbox using an injected EIP-6963 test wallet for the sender. The UI recovered the same Miden address and balance, displayed the receive dialog, and returned to sign-in with its Miden store released after logout. Miden WASM loaded after sign-in when the user selected **Connect to Miden**.

A separate browser test supplemented the sender's live Guardian lookup with two locally generated account states. The chooser offered the two accounts that the EVM key could sign for alone, filtered out the account requiring two signers, and recovered the account selected by the app.

Interrupting the first RPC request for the genesis block rejected the connection. The browser then reported zero session databases in IndexedDB.

### Guardian 0.20.0 on 1 December 2026

Two dedicated EVM test signers exercised the pilot's browser wallet API on the public Guardian 0.20.0 server with v2 sessions and Miden JS 0.17.8. The 0.19.0 OpenZeppelin SDKs created the sender using the pilot's account derivation and claimed a 10 USDCx faucet note. The sender's confirmed balance was **9.999874 USDCx**. In a fresh browser profile with empty IndexedDB, the 0.20.0 pilot recovered the same Miden address, balance and account nonce (`1`).

| Operation | Confirmed block | Sender balance (USDCx) | Recipient balance (USDCx) |
| --- | --- | ---: | ---: |
| Claim faucet note with the 0.19.0 SDKs | [1,598,625](https://testnet.midenscan.com/tx/0x0a92051efce79d8f10a3d03c25841ce53347d00b95a207ede0b0466bd2b24c03) | 9.999874 | — |
| Send 1 USDCx with the 0.20.0 pilot | [1,598,651](https://testnet.midenscan.com/tx/0x7a6b491c3260c59499daf2b01d0451755d2c0c353bc4ac53b90f4a51cfbf0409) | 8.999748 | 0 |
| Claim that note with the 0.20.0 pilot | [1,598,669](https://testnet.midenscan.com/tx/0x1531014017b5f520250c9eb4c8ff935befcdcb6688da78828290006356f4550f) | 8.999748 | 0.999874 |

The sender was `mtst1azu76ke4ecs2zqt0wzmyu4926uflh242` and the recipient was `mtst1az08lclc4u3gfsffj9mpv560mujhglv0`. The test matched the public P2ID note ID in the sender's outputs, the recipient's available notes and the recipient's canonical claim inputs. After the claim the note disappeared from the available list. The send and the claim each cost 0.000126 USDCx. Miden RPC confirmed both transaction IDs at the blocks above. [Payment note](https://testnet.midenscan.com/note/0x3c0a9040f888b66f9948a0c49d861235b5ac3de960498e44fadeae5c10c5057c)

A separate Vite app installed the 0.1.1 tarball and reopened each account in a fresh browser profile through the package's public exports. It read the final balances of 8.999748 and 0.999874 USDCx and matched the note in both accounts' confirmed histories.

### Earlier pilot runs

Dynamic sandbox email verification ran in two separate browsers and created an embedded EVM wallet in each. The first wallet claimed funds from the faucet and sent 1 USDCx via a public P2ID note. The second wallet claimed the note and received 0.999874 USDCx after the fee. After a canceled review, the sender’s balance remained at 9.999874 USDCx until the authorized transfer. [Faucet claim with Dynamic](https://testnet.midenscan.com/tx/0x2abf9328a79f031560d4bea34f8fb75b69a920c3521e144b5b71322199780326) · [Transfer with Dynamic](https://testnet.midenscan.com/tx/0xebd74b84b46a83fa3d864507833d1f14bd42106de45a418a61e8798adeb1dcc5) · [Recipient’s claim](https://testnet.midenscan.com/tx/0xb2b1329e83caf49efc1a296fa9afb7a486cc270e31d53b4eb427d0e579e4c50e)

Brave simulated a second device on the same machine using separate browser storage. When the recipient signed out of Brave, the demo cleared their account details from the screen. The sender verified the email code again and recovered the same EVM and Miden addresses, a balance of 8.999748 USDCx, and a pending public note for 10 USDCx. From Brave, the sender signed another transfer of 2 USDCx and verified its confirmation. The sandbox had device registration and MFA disabled during this test. [Transfer after recovery with Dynamic](https://testnet.midenscan.com/tx/0x29e40bd5c24071e3b7cabb89a088786a4f24dbe0fe0fe886d44c6c3ce5e3db30)

The diagnostics recorded 260.9 seconds from the first OTP request to the first confirmation, including time spent waiting for manual steps, with five Dynamic signatures and one transaction authorization. Miden account recovery took 16.7 seconds after connecting the signer. Both test sessions ended with sign-out.

The browser test of the wallet core used two ephemeral EIP-712 signers. It confirmed the initial claim, the transfer, the recipient’s claim, and another transfer after recovering the same account ID in a fresh store. The test also verified cancellation, proposal reuse after a lost response, and removal of session stores on close. [Initial claim](https://testnet.midenscan.com/tx/0xebb3a534267cfb295d3e404b2d0884fe928d7f130ad473f85b02cee56c7fbcb2) · [First transfer](https://testnet.midenscan.com/tx/0x67b63b1199c26e3ab000ab35bb8666c9f6689a28ed689ef9927e52f0d2e1af16) · [Recipient’s claim](https://testnet.midenscan.com/tx/0x5a9399c317fc96e2189fe1c0968dc97784507ffa5db1332b0f3392087af1216b) · [Transfer after recovery](https://testnet.midenscan.com/tx/0xb8fc9a0a126a959000a840a6d335f1f85393039d29408d922b488106e7d93a4e)

A separate test interrupted the connection to the prover after signing. The client checked Guardian, generated a new proof for the same transaction, and confirmed the claim in block 1,262,853. [Confirmation after retry](https://testnet.midenscan.com/tx/0xbabaa6304454c67a521ecfa1848683ab895b872ce122c9aa55fec32a4812c3cc)
