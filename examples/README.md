# Add Miden to an existing wallet app

For a small integration with your own EVM wallet, start with the [SDK quickstart](../sdk/README.md) and [first-payment example](../sdk/guides/first-payment.ts). [Recorded runs](VERIFICATION.md) name the version each result applies to.

The Reown and Privy examples use the Ethereum wallet selected by the host app to send fungible and non-fungible assets, claim notes and fill private swap offers on Miden Testnet. Before preparing a private transfer, claim or swap, the user reviews which services receive the note data. The Dynamic demo is the third runnable integration. [Dynamic demo](../demo/README.md)

| Host | What Gotty receives | Integration |
| --- | --- | --- |
| Reown AppKit | The active `eip155` address and EIP-1193 provider from AppKit, passed to `fromEip1193`. | [Reown example](reown/host.tsx) · [AppKit hooks](https://docs.reown.com/appkit/react/core/hooks#useappkitprovider) |
| Privy | A viem `signTypedData` callback bound to the selected `ConnectedWallet` and its Ethereum address, passed to `fromTypedDataSigner`. | [Privy example](privy/host.tsx) · [Privy providers](https://docs.privy.io/wallets/using-wallets/ethereum/ethereum-provider) · [viem signing](https://viem.sh/docs/actions/wallet/signTypedData) |
| Dynamic | A selected Dynamic wallet and a handler for additional verification when required. | [Dynamic integration](../demo/src/ui/session.tsx) · [Optional adapter](../sdk/guides/wallet.md#dynamic-adapter) |

In an existing app, keep its wallet provider and sign-in UI. Install the Gotty archive in that app, copy the binding for its connector, and call `connectMiden` from the user's **Connect to Miden** action. The standalone examples each initialize their own host so you can run them from a fresh checkout.

When copying the Privy example into an existing app with `@privy-io/react-auth@3.52.1`, install the two Solana programs its production wallet UI imports, including for Ethereum login. The standalone example already includes them.

```sh
npm install --save-exact @solana-program/system@0.10.0 @solana-program/token@0.9.0
```

### Tested wallets and environments

The development SDK targets Miden testnet with Miden JS 0.19.2 and OpenZeppelin clients 0.22.0. [Upgrade from 0.23.0](../sdk/guides/wallet.md#upgrade-from-0230) Each row names the environment and links to the recorded run. The standalone examples pin Reown AppKit 2.0.0, Privy React Auth 3.52.1 and the Dynamic SDK at 1.53.0. [Example versions](package.json) · [Dynamic versions](../demo/package.json)

| Host and selected wallet | Verified action | Environment and evidence |
| --- | --- | --- |
| Reown with MetaMask Mobile | Claim 0.01 USDCx, reconnect, decline a transfer, then approve a fresh review for 0.001 USDCx. | Physical iPhone over WalletConnect, Gotty dev.3. [Phone and authenticator checks](VERIFICATION.md#phone-rejection-retry-and-authenticator-claim) |
| Reown with an external WalletKit 1.7.0 test wallet | Make a purchase, send and claim two currencies in one private note, and read a funded account from two concurrent sessions. | Chromium, live relay, Gotty 0.12–0.18. [Two-currency send](VERIFICATION.md#a-private-two-currency-payment-from-reown-to-privy-in-0180) · [Two-session balance read](VERIFICATION.md#reading-fungible-balances-in-0170) · [Public purchase](VERIFICATION.md#a-public-purchase-with-miden-walletprovider-in-0120) · [Private payout](VERIFICATION.md#a-private-payout-with-miden-walletprovider-in-0140) · [Two-currency claim](VERIFICATION.md#a-private-two-currency-claim-in-0160) |
| Reown with an injected EIP-6963 test wallet | Recover a private non-fungible transfer and request abandonment of an expired account operation. | Chromium, Gotty 0.20 and 0.21. [Sender recovery and recipient claim](VERIFICATION.md#a-private-non-fungible-transfer-from-privy-to-reown-in-0200) · [Expired operation](VERIFICATION.md#recovering-an-expired-operation-from-reown-and-privy-in-0210) |
| Reown with the MetaMask 13.59.0 extension | Send and claim 0.01 USDCx through the injected provider. | Desktop browser, Gotty 0.4.0. [Two receipts and connection details](VERIFICATION.md#reown-with-the-metamask-browser-extension) |
| Reown with the native Swift WalletApp | Recover two accounts and send and claim 0.01 USDCx through the relay. | iPhone 17 simulator, iOS 26.5, Gotty 0.4.1. This simulator run did not cover a physical phone. [Native wallet run](VERIFICATION.md#reown-through-the-walletconnect-relay) |
| Privy with an external Ethereum wallet | Sign in with SIWE, send and claim private notes, check a recovery from another device and share balances through React's `useWallet()`. | Chromium, Gotty 0.14 and 0.17 through 0.21. [Cross-device recovery](VERIFICATION.md#recovering-an-expired-operation-from-reown-and-privy-in-0210) · [Non-fungible send](VERIFICATION.md#a-private-non-fungible-transfer-from-privy-to-reown-in-0200) · [Non-fungible claim](VERIFICATION.md#a-private-non-fungible-claim-in-0190) · [Two-currency claim](VERIFICATION.md#a-private-two-currency-payment-from-reown-to-privy-in-0180) · [Balance read](VERIFICATION.md#reading-fungible-balances-in-0170) · [Private payout](VERIFICATION.md#a-private-payout-with-miden-walletprovider-in-0140) |
| Privy with an embedded Ethereum wallet | Claim the first USDCx and send 0.01 USDCx to a linked external account, which claimed the note. | Browser, Gotty 0.4.1. [Balances and receipts](VERIFICATION.md#privy-embedded-and-external-wallets) |
| Dynamic with an external Ethereum wallet | Recover the existing account and balance, then sign out. | Dynamic sandbox, EIP-6963 test wallet, Gotty 0.2.0. [External wallet run](../demo/README.md#sdk-020-with-existing-evm-wallets) |
| Dynamic with an embedded wallet | Recover a funded account and claim a public note with an authenticator app. | Dynamic sandbox with signing verification, Gotty dev.3. [Authenticator claim](VERIFICATION.md#phone-rejection-retry-and-authenticator-claim) · [Earlier pilot without MFA](../demo/README.md#earlier-pilot-runs) |

For a wallet exposing `signTypedData` directly, the signer and the EIP-1193 provider both recovered the same account in separate profiles. Closing one session left the other able to refresh the balance with its existing Guardian grant. [Two active sessions](../demo/README.md#sdk-021-with-two-active-sessions)

### Use an existing ethers v6 signer

The `fromEthersSigner` example adapts an ethers `Signer` to Gotty’s typed-data callback. It passes the selected wallet address, copies the field arrays and lets ethers derive `EIP712Domain` from the supplied domain. The host owns the lifetime of that wallet selection. The example test signs a Guardian transaction hash with an ethers wallet and recovers its selected address. [Ethers adapter](shared/ethersWallet.ts) · [Signature test](tests/ethers.test.mjs)

```ts
import { connectMiden } from '@gotty/miden'
import { fromEthersSigner } from './shared/ethersWallet'

const session = await connectMiden({
  wallet: fromEthersSigner(selectedAddress, signer),
  signal: walletSelection.signal,
})
```

## Run a connector

Use Node.js 22.13+ on the 22.x line or Node.js 24+. From the repository root, build the SDK and install the examples' independent dependencies. The funding journal tests also load the compiled bridge. Repeat the bridge build after changing its source.

```sh
npm ci
npm run build --workspace ./sdk
npm run build --workspace ./bridge
cd examples
npm ci
cp -n .env.example .env.local
```

Set the public ID for the example you want to run in `examples/.env.local`. Vite includes these values in the browser bundle.

- **Reown.** Set `VITE_REOWN_PROJECT_ID` to your Reown project ID. Allow your development origin in the project's settings. Run `npm run dev:reown`, open `/reown/`, and connect through AppKit. The example initializes the Ethers adapter on Sepolia. The EVM wallet signs Guardian EIP-712 messages for Miden. A mobile WalletConnect session must allow `eth_signTypedData_v4` for the chosen account. [AppKit installation](https://docs.reown.com/appkit/react/core/installation)
- **Privy.** Set `VITE_PRIVY_APP_ID` to your Privy app ID, enable email and external wallet login, and allow your development origin. Run `npm run dev:privy` and open `/privy/`. The standalone host is configured to create an Ethereum embedded wallet for users who sign in without a wallet. With multiple connected wallets, select the one you want to use. [Privy setup](https://docs.privy.io/basics/react/quickstart)

The development origin is normally `http://localhost:5173`. To test WalletConnect on another device, use your HTTPS test origin. Start Vite again after changing a public ID.

After selecting the EVM wallet, choose **Transaction proving** before connecting to Miden. **Remote prover** sends the witness to the displayed service. **This browser** generates the proof in a worker on the device. Private reviews also show what Guardian receives, what the RPC looks up and what validators can read. The selection applies to this Miden session. [Proving options and disclosures](../sdk/guides/wallet.md#generate-the-transaction-proof-on-the-users-device)

After a delay, use **Check status** while a new review is open. Signing stops at the approval deadline. A previously signed transaction can still land in that block. If an account update remains pending, follow **Review recovery options**. Inspect the saved operation before deciding whether to request abandonment.

### Run the verified candidate

The examples install a packed copy of `../sdk` using npm's `install-links` setting and resolve the package's public exports in both development and production. For the [verified candidate](../CONTRIBUTING.md#prepare-a-private-candidate), use the retained archive from `artifacts/`. Run these commands from `examples/` after installing the example dependencies.

```sh
sdk_version=$(node -p "require('../sdk/package.json').version")
candidate="../artifacts/$sdk_version"
(cd "$candidate" && shasum -a 256 -c SHA256SUMS) &&
  npm install --no-save --package-lock=true "$candidate/gotty-miden-$sdk_version.tgz" &&
  npm test &&
  npm run build &&
  npm run preview
```

Both entry pages share a Vite configuration. Set the public IDs before a production build. [Vite configuration](vite.config.ts)

### Request a payment from a separate checkout

Start Reown or Privy on `http://localhost:5173` and run `npm run dev:checkout` in a second terminal in `examples/`. The host embeds `http://localhost:5174/checkout/`. For a deployment, set `VITE_CHECKOUT_ORIGIN` to the merchant's HTTPS origin and `VITE_CHECKOUT_HOST_ORIGIN` to the separate wallet origin when building. Set `VITE_CHECKOUT_RECIPIENT` and `VITE_CHECKOUT_FAUCET_ID` to fix the recipient and asset. Without those settings the demo accepts both in the checkout, with the testnet USDCx issuer prefilled.

1. Connect the selected Ethereum wallet to Miden. In the wallet, select **Open merchant checkout**, then **Share Miden address**. The frame receives the selected address and network when you choose **Connect payment host** inside it.
2. Verify the merchant address and issuer. **Request payment** creates a public payment request for 10,000 base units with Miden’s official `Transaction.createSendTransaction`. In the wallet, check the requesting origin, request ID, recipient, paying account and asset. **Review checkout request** gives the host permission to prepare this payment and calculate its fee. **Decline request** stops here.
3. Check the prepared payment and its network fee. **Approve checkout payment** continues to the selected Ethereum wallet. **Deny payment** returns the decision to the checkout. If Guardian cannot confirm a signature the wallet already supplied, the wallet host shows the same request and proposal IDs. **Resume signed approval** continues with that signature. **Check status only** reads the original payment's status. Closing or reloading the checkout ends the chance to resume that signature from this prompt.
4. The checkout checks a pending or confirmed request for up to 90 seconds. **Check payment status** reads the same purchase. If the host revokes the connection or the frame reloads, share the address and connect it again. The checkout retains the ID in the tab's session storage. The host tracks it in IndexedDB by merchant origin, Miden network, account and request ID. A transaction ID and block establish inclusion of the public payment. The merchant claims the payment note separately and decides how to fulfill the order.

The host displays preparation errors locally. Closing the checkout revokes the grant and refreshes the account balance. If you supply your own order IDs, validate them with `isPaymentRequestId` from `@gotty/miden/dapp` before reserving an order. Use 1 to 128 characters from `[A-Za-z0-9._:-]`.

The classic checkout remembers the request in this tab. Closing the tab can lose that reference. If saving a confirmation fails, keep the order ID and receipt before reloading. The host still tracks its own record. A confirmation seen during polling also counts. A later inconclusive or conflicting reply leaves the order awaiting a receipt.

If a status check returns **unknown** and there is no prior confirmation, **Resume this request** reopens the original ID and terms. The host checks any recorded decision before offering a fresh review. Check wallet history and the recipient’s records first if the host’s saved data changed or was cleared, because a new authorization could pay twice.

### Use the Miden React WalletProvider for a public purchase

Run the wallet and merchant on the two origins above. Set `VITE_CHECKOUT_RECIPIENT` to the merchant's testnet Miden address and optionally `VITE_CHECKOUT_FAUCET_ID` in the merchant build. A day pass costs 1,000 base units of that issuer. The default issuer is testnet USDCx.

1. In Reown or Privy, select **Open merchant checkout**, choose **Public payments with Miden WalletProvider**, then **Share Miden address**. The host embeds the merchant's `/adapter-checkout/` page.
2. Select **Connect payment host** in the frame. The merchant uses the official `WalletProvider` and `useWallet` with a Gotty adapter, testnet, `UponRequest` and `AllowedPrivateData.None`. Your Ethereum wallet stays in the host.
3. Select **Pay for day pass**. The merchant saves the invoice ID and terms in its IndexedDB before passing a public `Transaction.createSendTransaction(...)` to `useWallet().requestTransaction`. Compare the item price, recipient and issuer with the host's approval, including its network fee.
4. After a reload or interrupted response, grant the same account again and select **Check invoice status**. This read uses the original invoice ID. If the host answers **unknown** and this invoice has neither a confirmation nor a transaction ID, **Resume this invoice** reuses its saved terms and ID. Check wallet history first if the host's records were cleared or changed. A transaction ID returned by the adapter already verifies inclusion and stays available even if a later read cannot supply the block. Once the invoice is settled, **Start another purchase** creates a separate invoice, even for the same item and terms. Each tab remembers its selected invoice. In the same browser storage partition, **Saved invoices** lists earlier purchases for the connected payer.

For **pending** and **confirmed** invoices and payouts, the checkout checks the original ID for up to 90 seconds. Switching orders or disconnecting stops the wait. If the result is **unknown** or the wait ends without a receipt, check the same order manually. **Denied** records the host’s refusal. These checks never ask for a new spending signature. [Status component](adapter-checkout/InvoiceStatus.tsx)

To read the public note from an included payment, choose **Public payments and output notes with Miden WalletProvider** in the host, then **Share Miden address**. In the checkout, select the saved invoice, check its status, and choose **View public payment note**. On that click `useWallet().waitForTransaction(txHash, 30_000)` loads Miden WASM to deserialize the returned note. The merchant saves its ID alongside the invoice and block. If the note is unavailable, the payment receipt remains visible and the user can check it again. The wallet verifies the original order under this merchant origin and paying account. On a device without the host’s order record, the merchant can still show its own saved receipt.

The example installs the official React adapter at 0.19.0 with Miden JS 0.19.2. The merchant supplies the saved invoice ID through the adapter’s `getRequestId` callback. [Official Miden WalletProvider](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/react/WalletProvider.tsx) · [Merchant implementation](adapter-checkout/main.tsx)

The React adapter re-exports a signer provider that imports the Miden client. The [merchant build](vite.config.ts) uses the public `@miden-sdk/miden-sdk/lazy` entry and lets Rollup drop the unused signer provider in adapter 0.19.0. The merchant connects and requests payment without fetching the runtime. Reading a public payment note loads it on demand. Recheck the provider’s top-level effects and run `npm test --prefix examples` from the repository root when upgrading. The Reown and Privy builds use the default client when the wallet opens Miden. `npm run build` produces both hosts and both checkout pages in `dist/`.

### Read fungible balances with the Miden React WalletProvider

Use Gotty 0.17 or later in both apps. You can try it with an empty account.

1. Open your Miden account in the Reown or Privy host. Choose **Open merchant checkout**, select **Read fungible balances with Miden WalletProvider**, then **Share Miden address**. In the embedded app, choose **Connect Miden account**.
2. Choose **Request balances**. The wallet host shows the requesting site and the selected account. **Decline balance request** leaves the app without a result. Choose **Request balances** again and **Share balances once** to disclose all fungible holdings.
3. Each row identifies the faucet by its testnet address and shows its integer balance in base units. An empty vault produces a separate empty state. A subsequent read needs a fresh approval. [Configure both apps](../sdk/guides/react.md#share-fungible-balances-with-usewallet) · [Example component](adapter-checkout/FungibleBalances.tsx)

### Claim a private payout with the Miden React WalletProvider

1. Open Reown or Privy with the recipient’s Ethereum wallet and activate its Miden account. Open the merchant checkout, choose **Claim a private payout with Miden WalletProvider**, then **Share Miden address**. In the merchant frame, choose **Connect payment host**.
2. Enter the private payout’s original note ID, the hexadecimal faucet ID and the amount in base units. Select its original Miden note file or serialized note. **Review payout with wallet** reserves the order in the merchant’s IndexedDB and invokes `useWallet().requestConsume`. The saved record includes the file digest. The file itself stays in memory in the merchant.
3. In the host, review which services receive note data before allowing the RPC check. Check the authenticated creator, receiving account, amount, fee and net credit, then choose **Approve payout claim** to sign with the connected EVM wallet.
4. After a reload, share and reconnect the same account. Select the saved payout and choose **Check payout status** to recover its own hash and block. An unavailable note can also have been claimed from another device. For an unresolved order, check wallet history before choosing **Review original payout** with the same file. [SDK setup](../sdk/guides/react.md#claim-a-private-payout-with-usewallet) · [Example component](adapter-checkout/PayoutCheckout.tsx)

If you mistyped the amount or selected an invalid file, choose **Check payout status**. When the wallet reports **denied**, **Start a new claim for this note** lets you submit corrected terms. The earlier order stays in the list. An unresolved order keeps its original ID and file. If you want to close an unresolved, unsigned request, re-open the original file and decline the wallet’s disclosure when offered.

### Pay a merchant privately with the Miden React WalletProvider

Set `VITE_CHECKOUT_RECIPIENT` to the merchant's receiving Miden account in both the wallet host and the checkout. Run the two origins described above with Gotty 0.15 or later. A day pass costs 1,000 base units of the configured fungible asset. The default issuer is testnet USDCx.

1. Connect the payer with Reown or Privy. Open the merchant checkout, choose **Pay a merchant privately with Miden WalletProvider** and share the Miden address. Choose **Connect payment host** in the frame. The host checks that both sides configured the same testnet recipient.
2. Choose **Pay privately for day pass**. The app persists the purchase ID, then calls `useWallet().requestSend`. Review the origin, recipient, amount, fee and private services in the wallet host before approving. **Check invoice status** retrieves the funding receipt for this purchase.
3. Use **Receive private note** for the funded purchase. Confirm the recipient and merchant in the host's delivery prompt. The demo commits the original to the merchant origin's IndexedDB in this browser before acknowledging it. **Download saved note** exports the merchant's copy for collection by its receiving account. After sign-out, reconnect the same payer and select the original invoice to download that copy.
4. If the file was saved but delivery confirmation failed, reconnect the same account and grant, select the existing invoice and choose **Receive private note** again. The original funding hash and order ID stay with that invoice. Choose **Start another purchase** for another day pass. [Adapter API and recovery](../sdk/guides/react.md#pay-a-merchant-privately-with-usewallet)

The React and classic checkouts keep separate inbox records. The React checkout identifies an invoice by wallet host, testnet, paying account, receiving account and order ID. Hex and Bech32m spellings of the same receiving account reopen the same invoice. To bring a classic purchase into a new integration, restore its business order and the matching wallet grant, then request delivery of the original file. All scripts served by the merchant origin share its browser storage. A hosted merchant service can enforce its own account permissions when persisting or exporting the received file.

### Accept a funded private SWAP from the checkout

The maker confirms offer creation, then shares the **Download offer for taker** file and its original note ID. Keep the maker backup and return file with the maker.

1. Open the merchant checkout in Reown or Privy. In **Checkout permission**, select **Allow private SWAP offers** before sharing the address. Inside the frame, select **Connect payment host**. This checkout requires the `privateSwapFill` feature.
2. Select the maker’s `.miden` offer (up to 64 KiB), enter its note ID, and enter the issuer and base-unit amount the offer pays to the taker. **Share offer with wallet host** hands that file to the selected host through Miden’s `Transaction.createConsumeTransaction`.
3. In the wallet, check the requesting origin, both assets and the services shown under **Share private swap details**. Continue to verify the offer. Then review the maker, private return note and native fee before **Approve swap fill** opens the EVM prompt. If the approval publication is interrupted, the original host session can offer **Resume signed approval** for that proposal.
4. To recover the receipt after a reload, choose the private checkout again, share the same account, reconnect and select **Check payment status**. The frame saves the order ID and selected account in tab session storage. Files and offer terms stay out of that record. Inclusion identifies the taker’s fill. The maker can claim the return separately.
5. If that check returns **unknown**, select **Reselect the original offer** and enter its original file, note ID, issuer and amount. The checkout verifies them locally against the saved order ID before sharing anything. The host checks its existing decision. An interrupted, undecided request returns to the disclosure step. If the host lost or replaced its saved data, check the wallet’s history before continuing.

### Claim a private payout from the checkout

The sender confirms a private Miden P2ID payment and delivers the original binary note file and its note ID to the recipient. After confirmation, a Gotty sender can save the `bytes` from `getPrivateNoteFile` as a `.miden` file and share it. The checkout accepts a standard private P2ID with one fungible asset, the recipient’s account tag and zero attachments. Enter the issuer and amount in base units as agreed with the sender.

1. In Reown or Privy, select **Open merchant checkout**, choose **Claim a private payout** under **Checkout permission**, and share the receiving Miden address. Select **Connect payment host** in the frame. The checkout enables the file input when the host grants `privateP2idClaim`.
2. Select the original `.miden` file (up to 64 KiB), enter its note ID, issuer and amount, then choose **Share payout with wallet host**. The frame passes Miden’s `Transaction.createConsumeTransaction` to `requestPrivateClaim`.
3. Under **Share private payout details**, check the receiving account, amount, issuer and services that will receive data. **Continue to claim review** permits the RPC to look up the note ID and a 16-bit nullifier prefix used to check whether it was spent. The next review shows the authenticated note creator, native fee and fee issuer. For a native payout it also shows the net balance change. **Approve payout claim** opens the wallet for this claim.
4. After a reload, reconnect the same account with the payout permission and choose **Check payment status**. The merchant saves the account and a salted order ID in this tab. The host's journal is local to this browser. An included receipt identifies this specific claim.
5. If the note is unavailable, check delivery with the sender and consult the original request. The note may be missing or consumed. If the status check returns **unknown**, **Reselect the original payout** verifies the file, ID, issuer and amount against the saved order before you can share it again. If you switched browsers or cleared the host's data, check your wallet history first.

### Pay a merchant privately and deliver its note

Set `VITE_CHECKOUT_RECIPIENT` to the merchant’s Miden testnet account in both builds. The wallet host reads its own configured recipient before granting access to the checkout origin. Set `VITE_CHECKOUT_FAUCET_ID` to a 15-byte hexadecimal issuer in the merchant build. The private checkout defaults to the native USDCx issuer and requests 1,000 base units (0.001 USDCx).

1. In Reown or Privy, open **Merchant checkout**, choose **Pay a merchant privately**, verify the recipient, then select **Share Miden address**. In the checkout select **Connect payment host**, then **Request private payment**.
2. In the wallet, check the services that receive the payment data, the recipient, the asset and the fee. Select **Approve private payment** to fund the note. The host saves its private file before asking for the EVM signature. **Check payment status** retrieves the transaction ID and block for the saved order.
3. After inclusion, select **Receive private note** in the checkout. The wallet shows the merchant origin, recipient, private note ID and funding transaction. **Share note with merchant** sends the file to that origin. The checkout writes it to IndexedDB before acknowledging delivery. If delivery is interrupted, receive the same note again.
4. Reload the same checkout tab and browser storage partition. **Saved private notes** shows the local file and its note ID even while the payer is offline. Reconnect the same account and grant to check the funding receipt or finish delivery. The merchant’s recipient can use that file and ID to claim the payment. This example keeps the merchant copy in the receiving browser profile. Download the file before clearing its site data.

## Try a payment

[Recover one public order across devices](../sdk/examples/durable-orders/README.md) with a server-side SQLite store.

1. Select **Connect to Miden** from an authenticated host wallet. If Guardian finds multiple compatible Miden accounts, choose one. The panel shows its Miden address and balance.
2. Obtain a public testnet faucet note at that address. Select **Check status**, then **Review claim**. Check the recipient, amount and fee before selecting **Authorize with wallet**. Approving a new claim shares the note with Guardian.
3. Use a second wallet to obtain a recipient Miden address. Record the opening balance. Enter that address and `0.01` USDCx, then select **Review transfer**. Verify the public payment, issuer and fee. Canceling the review returns to the form. Authorize the reviewed payment once.
4. Select **Check status** until the account reports confirmation. Open the transaction link and check the original block. The recipient can check their own notes. A claim has its own fee and confirmation.
5. For the two-device check, follow the handle transfer below. Use a clean browser on a second physical device, reconnect the same wallet and check the saved operation. Compare the account, proposal, transaction, block, history and balance after one payment and fee. Stop if recovery requests another spend.

If a wallet request closes without a clear result, choose **Check status** before trying again. A lost response can follow a successful signature. If the check fails, new transfers, merchant checkout and recallable payments stay blocked. If the account refreshed but the transaction lookup failed, the panel shows the updated balance. Check status again for the receipt.

To match a USDCx payment across browsers, expand **Recent confirmed USDCx payments**. Compare the note ID under the sent amount with **Note ID** in the corresponding row of Dynamic’s **Confirmed activity**.

The panel imports the wallet SDK on **Connect to Miden**. It reads the account on connection and when the user chooses **Check status**. On a later visit in the same browser, the Reown and Privy hosts [open the known account](../sdk/guides/wallet.md#reconnect-in-the-same-browser) with one signature. If Guardian confirms a payment before the node reports its block, **Check status** can add the transaction link once both sources identify the same transaction. If the account read fails, the last known balance stays visible. Gotty refuses a new payment while Guardian has the original transaction in its queue. [Shared wallet panel](shared/WalletPanel.tsx) · [Session hook](shared/panel/useMidenPanel.ts) · [Recovery checkpoints](shared/panel/checkpoints.ts) · [SDK integration reference](../sdk/README.md)

**After a reload or lost reply**, reconnect the same Ethereum wallet and Miden account. Open **Track saved transfers and claims**, select the original proposal and choose **Check saved operation**. This read works even if the latest account activity concerns another payment. Verify the transaction ID and block before treating the operation as included.

The panel [stores each proposal in IndexedDB](shared/panel/transferCheckpoint.ts) before approval and adds the transaction ID and expiry before broadcast. A failed write stops that step. This record stays in the same browser profile and origin. For another device, use **Download transfer or claim handle** once the saved transaction ID appears, then import that file in the same panel. The earlier review download contains only the proposal.

If Guardian’s reply is lost after the wallet signs, the review shows the original proposal ID and **Resume signed approval**. This action checks that proposal and can resend its existing signature. **Cancel** closes the review. After a reload, use the saved operation handle to check its status. [Approval and operation recovery](../sdk/guides/recovery.md#recover-an-operation-after-a-reload)

The host controls login, wallet changes and logout. The panel aborts its binding when the selected address or provider changes or when the component unmounts. When Guardian or the [browser](../sdk/guides/wallet.md#private-data-in-the-browser) ends the Miden session, the host login stays available. The panel shows the reason and the last known balance and lets the user choose **Reconnect to Miden** to reopen the same account. If the Ethereum wallet changes accounts or disconnects, the panel clears the balance and saved Miden account choice. Two embedded wallets assigned to the same email can have different signing keys and Miden accounts. For a cross-connector recovery check, select the same external signing address and Miden testnet service in both apps.

### Try a recallable USDCx payment

Open **Recallable USDCx payments** in Reown, Privy or the Dynamic demo with a funded testnet account.

1. Enter a different Miden recipient, a USDCx amount and a future **Absolute reclaim block**. The panel shows the last synced block for reference. Choose **Review recallable payment** and check the recipient, fee and height.
2. Choose **Download funding record** to keep the creation handle and public note ID for another device. Choose **Authorize with wallet** to fund the note. **Check operation status** tracks the selected proposal. Guardian can confirm it as canonical before Miden supplies the transaction ID and inclusion block. A file can pair a real transaction with a different note ID. **Review sender recovery** checks that the original transaction funded that exact note and that the sender can still consume it.
3. The recipient can claim the payment in their inbox, including after the chosen height. To recover an unclaimed payment as its sender, reconnect the original account, select its saved payment or choose **Import funding record**, then **Review sender recovery**. Check the funding transaction, recipient, amount and fee before authorizing.
4. Select the saved payment after a reload to see **Sender recovery attempts**. Each attempt has its own proposal, status button and downloadable operation handle. The wallet saves that handle before the signature and adds its transaction ID before broadcast. On another device, **Import operation handle** and **Check operation status** track the chosen attempt. Verifying a recipient’s credit requires the receipt of their own consumption. [Operation status](../sdk/guides/recovery.md#recover-an-operation-after-a-reload) · [Transaction receipts in viem](https://viem.sh/docs/actions/public/waitForTransactionReceipt)

From the chosen block both parties can consume the note. Only the first included consumption receives the funds. [SDK integration](../sdk/guides/payments.md#send-a-public-payment-the-sender-can-recover) · [Shared example](shared/RecallablePayments.tsx)

## Read non-fungible assets in the wallet

Open Miden in the Reown or Privy host, then expand **Non-fungible assets** under **Your Miden account**. **Check status** refreshes the selected account. Each row shows the issuer, full vault key and full value in the account snapshot. The nonce identifies the account version. The block number shows how far the chain and note sync reached during that refresh. While an account update is pending, the host waits for a consistent snapshot. An empty result applies only to that account version. A piece still in a delivery note enters the vault when the recipient claims it.

An application that already owns the wallet session can select its collection by issuer using the native SDK. The inventory panel reads the snapshot already used for the balance. Opening the panel makes no additional RPC request or wallet signature. The merchant frame receives none of these rows. [Account snapshots](../sdk/guides/account.md#watch-an-account) · [Host component](shared/NonFungibleInventory.tsx)

```ts
import type { MidenSession } from '@gotty/miden'
import { toTestnetAccountId } from '@gotty/miden/dapp'

export async function readCollection(session: MidenSession, issuer: string) {
  const issuerId = toTestnetAccountId(issuer)
  const snapshot = await session.refresh()
  session.signal.throwIfAborted()
  if (snapshot.pending) return { status: 'updating' } as const
  const assets = snapshot.account.assets.filter(asset =>
    asset.kind === 'nonFungible' && asset.issuerId === issuerId)
  return { status: 'synced', accountId: snapshot.account.id, nonce: snapshot.account.nonce, syncHeight: snapshot.syncHeight, assets } as const
}
```

For the Miden Name testnet issuer, the example also displays a readable label when all four key elements and all four value elements match the published codec 1 layout. Other assets keep their raw fields. The example uses the fixed testnet issuer and local SDK words. It sends no account data to Miden Name. This display supports wallet inspection. Registration, payment resolution and independently verifiable ownership each require their own protocol evidence. [Example decoder](shared/midenName.ts) · [Deployment](https://testnet.miden.name/config.json) · [Asset layout](https://docs.miden.name/docs/miden-name/registry-and-ownership/) · [Integration guide](https://docs.miden.name/docs/miden-name/integration/)

## Send one private non-fungible asset

The Reown and Privy hosts call `session.preparePrivateNonFungibleSend` in Gotty 0.20 to send one asset from the selected account’s vault in a private Miden testnet P2ID. The asset’s issuer must have transfer callbacks disabled. The sender needs testnet USDCx to fund the note and the recipient needs USDCx for their own claim.

1. Under **Non-fungible assets**, find the piece by its issuer, full vault key and full value. Expand **Send this asset** on that row, enter the recipient’s Miden testnet address and select **Review non-fungible send**. Refreshing the inventory or switching wallets closes the selection.
2. Review the recipient, asset and services under **Share private transfer details**. Choose **Continue to transfer review** and verify the output note ID, exact piece and separate USDCx fee. **Authorize with wallet** commits the original file and proposal handle to this browser before asking for a signature. The browser saves the updated handle with its transaction ID before broadcast.
3. Under **Recover or deliver a private note**, download the private sender backup and keep it with the sending wallet. If publication was interrupted, **Resume signed approval** in the original session continues with its existing signature. A new profile can open the same Miden account and Guardian and import the backup. **Recover published approval** verifies the original proposal and its signature with Guardian. A backup with a transaction ID follows that transaction through **Check funding receipt**.
4. Choose **Check funding receipt**. Once the wallet verifies the original note in its funding transaction, enter the destination again under **Confirm recipient Miden address**. Save **Download private note for recipient** and **Download delivery order JSON** as separate files. Send both to that recipient through their chosen private channel.
5. The recipient compares the issuer, full key and value with the piece they agreed to receive. They open **Claim a private non-fungible asset**, paste the delivery order JSON and select the original note. Their separate approval and fee claim the piece into their vault. [Recipient walkthrough](#claim-one-private-non-fungible-asset)

## Send and deliver one private note with several currencies

Use Gotty 0.18 or later in the Reown or Privy host. Open the funded sender’s Miden account. The sender needs the assets to send and enough testnet USDCx for the network fee. The recipient can reopen their own account after delivery.

1. Open **Send a private note with multiple assets**. Enter one recipient address and one to sixteen different fungible issuers with gross integer amounts in base units. **Add asset** and **Remove asset** adjust the list. Select **Review private asset send**.
2. Check which services receive the private data and select **Continue to transfer review**. Verify the sender, recipient, output note ID, per-issuer debits and native fee. **Authorize with wallet** saves the original private note and its operation in the sender’s IndexedDB before requesting the signature. Canceling the disclosure or review stops the flow.
3. Under **Recover or deliver a private note**, select the proposal. **Download private sender backup** saves a JSON file containing the note, terms and available operation checkpoint. Keep it private for recovery. A new browser profile can reopen the sending account and load that file under **Private sender backup from another device**. If the original session reports interrupted publication, use **Resume signed approval** there. For a handle with a transaction ID, keep checking that transaction. For a handle without a transaction ID, **Recover published approval** can verify a signature that reached Guardian and present its review before continuing.
4. Choose **Check funding receipt**. When the original note is verified in its funding transaction, the wallet shows the block and transaction. Enter the intended address under **Confirm recipient Miden address**. **Download private note for recipient** gives you the original `.miden` bytes for that address. Send the recipient those bytes, the note ID and the per-issuer terms through their chosen private channel.
5. The recipient opens **Claim a private note with multiple assets** and checks the file against the original terms. Their approval claims all the listed assets in one transaction. [Recipient walkthrough](#claim-one-private-note-with-several-currencies) · [SDK integration and recovery](../sdk/guides/private-notes.md#send-one-private-note-with-several-fungible-assets)

## Claim one private note with several currencies

1. Open a Miden session in the Reown or Privy example. Under **Claim a private note with multiple assets**, choose the original `.miden` file or serialized note. Enter the note ID, each issuer and its gross integer amount from your order. For example, a refund might specify 1,000 USDCx base units and 1 unit from a second faucet in the same note.
2. Select **Review private asset claim**. The first prompt identifies the private information and the services that receive it. **Verify note and review claim** lets the wallet check inclusion. The next screen names the authenticated sender and beneficiary and shows gross credits, net balance changes and the native fee.
3. **Save the operation handle before approval** downloads the proposal reference. **Authorize with wallet** approves the reviewed transaction. The tab records an updated handle with the transaction ID before broadcast. Open **Track a private claim operation** and choose **Download operation handle** to keep that version when closing the tab.
4. Open the same Miden account on another device. Choose the saved JSON under **Operation handle from another device** and select **Check claim operation status**. An included result links the exact transaction and block. A handle from a different operation on the same account can also be verified. Your saved order associates its handle with the refund. A proposal-only confirmation can identify the approved operation while the transaction ID is still unavailable. Keep the original note and order terms separately if you need to prepare the claim again. [SDK contract and disclosures](../sdk/guides/private-notes.md#claim-one-private-note-with-several-fungible-assets)

## Claim one private non-fungible asset

The Reown and Privy hosts call `session.preparePrivateNonFungibleClaim` to receive one non-fungible asset in a standard private Miden testnet P2ID with asset callbacks disabled. The recipient needs testnet USDCx for the network fee. Obtain the expected issuer, full vault key and full value from the order you accepted. Ask the sender for the original `.miden` file or serialized note and its note ID. An Expected note file can omit the ID and sender metadata. [Miden note assets](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/README.md#build-notes-with-either-asset-type) · [Private note handoff](https://docs.darwin.market/developers/client-notes#the-durable-handoff)

For example, a storefront can fill the wallet’s **Delivery order JSON** field from its order record and the sender’s delivery notice. The `recipientId` field is optional. When supplied, it must identify the open Miden account. `issuerId` accepts a testnet Bech32 address or hex account ID. The note ID, key and value are each complete 32-byte hex strings with a `0x` prefix.

```ts
const deliveryOrder = JSON.stringify({
  noteId: delivery.noteId,
  recipientId: order.midenAccountId,
  expectedAsset: {
    issuerId: order.item.issuerId,
    vaultKey: order.item.vaultKey,
    value: order.item.value,
  },
})
```

1. Open the receiving Miden account and expand **Claim a private non-fungible asset**. Paste the order, select the original note (up to 64 KiB), then choose **Review non-fungible claim**. The host checks the file against the order locally. A mismatch stops the claim.
2. Under **Share private claim details**, compare the receiving account, note ID and piece with your order. **Verify note and review claim** permits the RPC lookup of the note ID and a nullifier prefix. Before authorizing, check the services shown, the verified sender, the issuer, full key and value, and the separate native fee. The asset issuer identifies the collection. The verified sender is the account that created this note. You can cancel at either review.
3. Save the operation handle from the review with the order, then choose **Authorize with wallet**. For an interrupted signed approval in this session, **Resume signed approval** continues with the recorded signature. Under **Track a private claim operation**, download the updated handle when it shows the transaction ID. Keep the delivery order and original note file as well.
4. On another device, open the same Miden account and Guardian. Under **Track a private claim operation**, import the latest handle and choose **Check claim operation status**. Track an existing transaction ID until inclusion. Guardian confirmation can precede a transaction and block. The saved order associates the proposal with this piece. After inclusion, **Check status** refreshes **Non-fungible assets**, where you can compare the issuer, vault key and value in the recipient’s current account snapshot. [Native SDK example](../sdk/guides/private-notes.md#claim-one-private-non-fungible-asset)

## Try a private swap

The Reown and Privy examples let two EVM wallets complete a private fixed-price SWAP on Miden testnet. Fund the maker with the offered asset and the taker with the requested asset. Both accounts need USDCx for fees.

1. In the maker’s **Create a private swap offer** form, enter the two faucet IDs and amounts in integer base units. Choose **Review new offer** and read the service disclosure. Guardian receives the complete private offer when you sign. Check the price, both issuers and the network fee. A funded standard SWAP stays open until it is filled.
2. Select **Authorize with wallet**. Download the maker backup and select that file under **Verify saved maker backup**. The app checks its bytes before opening the wallet prompt. Keep the JSON backup for yourself.
3. Use **Check status** until the creation is confirmed. Select **Download offer for taker** and send that `.miden` file and its original note ID through your intended private channel. Anyone with these two items can take the offer at its fixed price. To share from a reopened maker backup, choose **Check offer and return**, review both assets, then **Verify creation with Guardian**. The app uses that account and nonce to check that the confirmed creation issued the selected offer.
4. The taker opens **Accept a private swap offer**, selects the offer file and enters the note ID. After consenting, compare what the taker pays and receives, the issuers, maker address and fee. Authorize the fill and check its receipt.
5. On the maker’s original or new device, connect the same EVM wallet and select the JSON backup under **Recover a private swap offer**. Choose **Check offer and return**, then **Allow return lookup**. When the verified payment appears, choose **Review return claim** and authorize the claim. It has a separate receipt and fee. [SDK creation and recovery API](../sdk/guides/swaps.md#create-a-private-swap-offer)

If the original tab closed after Guardian stored a signed creation and before execution began, choose **Restore signed creation** with the backup. The SDK checks the exact stored approval before offering to continue. If the file has a transaction ID or lacks the approval expiry, choose **Check creation status**. To resume a signed creation, use the original maker backup saved before signing. [Restore a signed creation](../sdk/guides/swaps.md#restore-a-signed-creation)

### Use a reference Miden client as maker

A taker using Gotty can also accept a standard private offer from the Miden JS client. The reference maker saves its expected P2ID details and delivers the offer file and ID to the taker. [Miden SWAP example](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/test/swap_transactions.test.ts)

```ts
import { NoteFile } from '@miden-sdk/miden-sdk'

const startBlock = await makerClient.getSyncHeight()
const tx = await makerClient.transactions.swap({
  account: makerId, type: 'private', paybackType: 'private',
  offer: { token: offeredFaucetId, amount: 1_000n },
  request: { token: requestedFaucetId, amount: 1n },
})
const [offer] = tx.result.executedTransaction().userOutputNotes()
const offerId = offer.id().toString()
const offerFile = NoteFile.fromOutputNote(offer).serialize()
const [expectedReturn] = tx.result.futureNotes()
const makerReturnFile = NoteFile.fromExpectedNote(expectedReturn.noteDetails, expectedReturn.tag, startBlock).serialize()
```

1. The maker saves `makerReturnFile` locally. Once the offer is confirmed, give the taker the binary `offerFile` and the original `offerId` through the intended private channel. Anyone holding the private offer details can fill it.
2. The taker connects to Miden. In **Accept a private swap offer**, choose the file, enter the original ID and select **Review swap offer**. Compare both issuers and amounts with the order. The first prompt asks permission to share the private note with the services shown.
3. In **Review swap fill**, check the maker, private return ID and network fee. **Authorize with wallet** signs the reviewed fill. Use **Check status** for its receipt, including after reloading the tab. The panel saves one swap operation handle per selected Ethereum and Miden account. It saves the proposal before asking the wallet to sign and the transaction ID before broadcasting. If a save fails, the panel stops at that step. To follow a different offer while a previous fill is unresolved, choose which one to track.
4. The maker imports the saved return details with `makerClient.notes.import(NoteFile.deserialize(makerReturnFile))` and calls `makerClient.syncChain()`. Once the record at the confirmed fill’s `paybackNoteId` is authenticated and unspent, the maker calls `makerClient.transactions.consume({ account: makerId, notes: [paybackNoteId] })`. That claim has its own receipt and fee. [SDK integration and disclosure flow](../sdk/guides/swaps.md#accept-a-private-swap-offer)

### Recover an expired Guardian candidate

In the Reown or Privy wallet, open **Recover an expired Guardian candidate** and select a wallet operation or import its original handle. The Dynamic demo offers the same action from its saved operations. Private sender and swap maker backups each offer a separate download of their operation handle. Select **Inspect candidate** to read the queue and signed block interval. An eligible review shows the transaction, its account and Guardian, the two account commitments, and whether the queue currently admits a successor.

Before asking Guardian to discard the candidate, review what can happen to a dependent operation created on another device. Confirm the consequence and select **Request abandonment with owner wallet**. The browser stores a checkpoint before opening the signing prompt. Download the checkpoint and open it in another browser with the same wallet. **Check candidate status** reads the outcome. Choose **Download original operation handle** to keep the selected handle for a fresh review if the request remains unconfirmed. [SDK states and integration code](../sdk/guides/recovery.md#resolve-an-expired-guardian-candidate)

If you switch wallets while the browser records Guardian’s acknowledgement, reconnect the original wallet in the same browser and select its saved checkpoint to download the acknowledgement.

### If a submitted fill stays pending

Keep the operation handle and select **Check status**. A failed RPC response can follow an approval that Guardian has already recorded. A second profile with the same EVM wallet can check that handle after opening its own session. The offer's return ID becomes claimable only when the fill lands. [Operation status and receipts](../sdk/guides/recovery.md#recover-an-operation-after-a-reload)

If the original tab still holds the proof, **Check status** can offer **Resend this transaction** with the original ID and expiry. The SDK allows one more delivery of that proof from the open session after checking the chain again. [Resend from the same session](../sdk/guides/recovery.md#resend-a-transaction-from-the-same-session)

If the signed approval has expired and the original proposal still holds the nonce, import its handle in **Recover an expired Guardian candidate**. The wallet checks Guardian and Miden and can ask the holder to authorize quarantine. Once the original fill is confirmed as abandoned, reread the account and the offer before preparing another fill. [Owner review and recovery states](../sdk/guides/recovery.md#resolve-an-expired-guardian-candidate)

## Verification

### Current private candidate

Use the [versioned verification workflow](../CONTRIBUTING.md#prepare-a-private-candidate) to create a local archive and the [first-payment ZIP](../trials/first-payment/README.md). The ZIP includes the single-tab and durable order examples from that archive. Use the same archive for the [wallet checklist](../scripts/release/checklist.md). Record each run in the [verification log](VERIFICATION.md). The [changelog](../CHANGELOG.md) records the SDK changes.
