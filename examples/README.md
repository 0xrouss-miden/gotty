# Add Miden to an existing wallet app

For a small integration with your own EVM wallet, start with the [SDK quickstart](../sdk/README.md) and [first-payment example](../sdk/guides/first-payment.ts). The test results below describe the versions named in each run.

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
| Reown with MetaMask Mobile | Claim 0.01 USDCx, reconnect, decline a transfer, then approve a fresh review for 0.001 USDCx. | Physical iPhone over WalletConnect, Gotty dev.3. [Phone and authenticator checks](#phone-rejection-retry-and-authenticator-claim) |
| Reown with an external WalletKit 1.7.0 test wallet | Make a purchase, send and claim two currencies in one private note, and read a funded account from two concurrent sessions. | Chromium, live relay, Gotty 0.12–0.18. [Two-currency send](#a-private-two-currency-payment-from-reown-to-privy-in-0180) · [Two-session balance read](#reading-fungible-balances-in-0170) · [Public purchase](#a-public-purchase-with-miden-walletprovider-in-0120) · [Private payout](#a-private-payout-with-miden-walletprovider-in-0140) · [Two-currency claim](#a-private-two-currency-claim-in-0160) |
| Reown with an injected EIP-6963 test wallet | Recover a private non-fungible transfer and request abandonment of an expired account operation. | Chromium, Gotty 0.20 and 0.21. [Sender recovery and recipient claim](#a-private-non-fungible-transfer-from-privy-to-reown-in-0200) · [Expired operation](#recovering-an-expired-operation-from-reown-and-privy-in-0210) |
| Reown with the MetaMask 13.59.0 extension | Send and claim 0.01 USDCx through the injected provider. | Desktop browser, Gotty 0.4.0. [Two receipts and connection details](#reown-with-the-metamask-browser-extension) |
| Reown with the native Swift WalletApp | Recover two accounts and send and claim 0.01 USDCx through the relay. | iPhone 17 simulator, iOS 26.5, Gotty 0.4.1. This simulator run did not cover a physical phone. [Native wallet run](#reown-through-the-walletconnect-relay) |
| Privy with an external Ethereum wallet | Sign in with SIWE, send and claim private notes, check a recovery from another device and share balances through React's `useWallet()`. | Chromium, Gotty 0.14 and 0.17 through 0.21. [Cross-device recovery](#recovering-an-expired-operation-from-reown-and-privy-in-0210) · [Non-fungible send](#a-private-non-fungible-transfer-from-privy-to-reown-in-0200) · [Non-fungible claim](#a-private-non-fungible-claim-in-0190) · [Two-currency claim](#a-private-two-currency-payment-from-reown-to-privy-in-0180) · [Balance read](#reading-fungible-balances-in-0170) · [Private payout](#a-private-payout-with-miden-walletprovider-in-0140) |
| Privy with an embedded Ethereum wallet | Claim the first USDCx and send 0.01 USDCx to a linked external account, which claimed the note. | Browser, Gotty 0.4.1. [Balances and receipts](#privy-embedded-and-external-wallets) |
| Dynamic with an external Ethereum wallet | Recover the existing account and balance, then sign out. | Dynamic sandbox, EIP-6963 test wallet, Gotty 0.2.0. [External wallet run](../demo/README.md#sdk-020-with-existing-evm-wallets) |
| Dynamic with an embedded wallet | Recover a funded account and claim a public note with an authenticator app. | Dynamic sandbox with signing verification, Gotty dev.3. [Authenticator claim](#phone-rejection-retry-and-authenticator-claim) · [Earlier pilot without MFA](../demo/README.md#earlier-pilot-runs) |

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

Use Node.js 22.13+ on the 22.x line or Node.js 24+. From the repository root, build the private SDK package and install the examples' independent dependencies.

```sh
npm ci
npm run pack:sdk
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

### Request a payment from a separate checkout

Start Reown or Privy on `http://localhost:5173` and run `npm run dev:checkout` in a second terminal in `examples/`. The host embeds `http://localhost:5174/checkout/`. For a deployment, set `VITE_CHECKOUT_ORIGIN` to the merchant's HTTPS origin and `VITE_CHECKOUT_HOST_ORIGIN` to the separate wallet origin when building. Set `VITE_CHECKOUT_RECIPIENT` and `VITE_CHECKOUT_FAUCET_ID` to fix the recipient and asset. Without those settings the demo accepts both in the checkout, with the testnet USDCx issuer prefilled.

1. Connect the selected Ethereum wallet to Miden. In the wallet, select **Open merchant checkout**, then **Share Miden address**. The frame receives the selected address and network when you choose **Connect payment host** inside it.
2. Verify the merchant address and issuer. **Request payment** creates a public payment request for 10,000 base units with Miden’s official `Transaction.createSendTransaction`. In the wallet, check the requesting origin, request ID, recipient, paying account and asset. **Review checkout request** gives the host permission to prepare this payment and calculate its fee. **Decline request** stops here.
3. Check the prepared payment and its network fee. **Approve checkout payment** continues to the selected Ethereum wallet. **Deny payment** returns the decision to the checkout. If Guardian cannot confirm a signature the wallet already supplied, the wallet host shows the same request and proposal IDs. **Resume signed approval** continues with that signature. **Check status only** reads the original payment's status. Closing or reloading the checkout ends the chance to resume that signature from this prompt.
4. Use **Check payment status** for the same purchase. If the frame reloads, share the address and connect it again. The checkout retains the ID in the tab's session storage. The host tracks it in IndexedDB by merchant origin, Miden network, account and request ID. A transaction ID and block establish inclusion of the public payment. The merchant claims the payment note separately and decides how to fulfill the order.

If a status check returns **unknown**, **Resume this request** reopens the original ID and terms. The host checks any recorded decision before offering a fresh review. Check your payment history first if the host’s saved data changed or was cleared, because a new authorization could pay twice.

### Use the Miden React WalletProvider for a public purchase

Run the wallet and merchant on the two origins above. Set `VITE_CHECKOUT_RECIPIENT` to the merchant's testnet Miden address and optionally `VITE_CHECKOUT_FAUCET_ID` in the merchant build. A day pass costs 1,000 base units of that issuer. The default issuer is testnet USDCx.

1. In Reown or Privy, select **Open merchant checkout**, choose **Public payments with Miden WalletProvider**, then **Share Miden address**. The host embeds the merchant's `/adapter-checkout/` page.
2. Select **Connect payment host** in the frame. The merchant uses the official `WalletProvider` and `useWallet` with a Gotty adapter, testnet, `UponRequest` and `AllowedPrivateData.None`. Your Ethereum wallet stays in the host.
3. Select **Pay for day pass**. The merchant saves the invoice ID and terms in its IndexedDB before passing a public `Transaction.createSendTransaction(...)` to `useWallet().requestTransaction`. Compare the item price, recipient and issuer with the host's approval, including its network fee.
4. After a reload or interrupted response, grant the same account again and select **Check invoice status**. This read uses the original invoice ID. If the host answers **unknown** and this invoice has no transaction ID, **Resume this invoice** reuses its saved terms and ID. Check wallet history first if the host's records were cleared or changed. A transaction ID returned by the adapter already verifies inclusion and stays available even if a later read cannot supply the block. Once the invoice is settled, **Start another purchase** creates a separate invoice, even for the same item and terms. Each tab remembers its selected invoice. In the same browser storage partition, **Saved invoices** lists earlier purchases for the connected payer.

To read the public note from an included payment, choose **Public payments and output notes with Miden WalletProvider** in the host, then **Share Miden address**. In the checkout, select the saved invoice, check its status, and choose **View public payment note**. On that click `useWallet().waitForTransaction(txHash, 30_000)` loads Miden WASM to deserialize the returned note. The merchant saves its ID alongside the invoice and block. If the note is unavailable, the payment receipt remains visible and the user can check it again. The wallet verifies the original order under this merchant origin and paying account. On a device without the host’s order record, the merchant can still show its own saved receipt.

The example installs the official React adapter at 0.19.0 with Miden JS 0.19.2. The merchant supplies the saved invoice ID through the adapter’s `getRequestId` callback. [Official Miden WalletProvider](https://github.com/0xMiden/web-sdk/blob/v0.17.8/packages/adapter/react/WalletProvider.tsx) · [Merchant implementation](adapter-checkout/main.tsx)

In the merchant app the React adapter’s default entry imports the Miden client and starts its WebAssembly on page load. This merchant only submits requests to its wallet host. Its Vite configuration resolves the exact `@miden-sdk/miden-sdk` import to the public `@miden-sdk/miden-sdk/lazy` entry, so opening the checkout and requesting a payment require no WebAssembly in the frame. Use this alias in your merchant’s build if it has the same role. The Reown and Privy builds use the default client when the wallet opens Miden. `npm run build` produces both hosts and both checkout pages in `dist/`. [Merchant Vite configuration](vite.checkout.config.ts) · [Miden client exports](https://github.com/0xMiden/web-sdk/blob/v0.17.8/crates/web-client/package.json)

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

The sender confirms a private Miden P2ID payment and delivers the original binary note file and its note ID to the recipient. A Gotty sender can save the `bytes` from the private send's `saveNoteFile` callback as a `.miden` file and share it after confirmation. The checkout accepts a standard private P2ID with one fungible asset, the recipient’s account tag and zero attachments. Enter the issuer and amount in base units as agreed with the sender.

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

The examples install a packed copy of `../sdk` using npm's `install-links` setting and resolve the package's public exports in both development and production. To run against the exact release archive generated in the first step, use these commands from `examples/`.

```sh
sdk_version=$(node -p "require('../sdk/package.json').version")
npm install --no-save --package-lock=true "../sdk/gotty-miden-$sdk_version.tgz"
npm test
npm run build
npm run preview
```

Both entry pages share a Vite configuration. Set the public IDs before a production build. [Vite configuration](vite.config.ts)

## Try a payment

[Recover one public order across devices](../sdk/examples/durable-orders/README.md) with a server-side SQLite store.

1. Select **Connect to Miden** from an authenticated host wallet. If Guardian finds multiple compatible Miden accounts, choose one. The panel shows its Miden address and balance.
2. Obtain a public testnet faucet note at that address. Select **Check status**, then **Review claim**. Check the recipient, amount and fee before selecting **Authorize with wallet**. Approving a new claim shares the note with Guardian.
3. Use a second wallet to obtain a recipient Miden address. In the funded account enter that address and an amount, then select **Review transfer**. Canceling the review returns to the form. Authorizing it submits the reviewed payment.
4. Select **Check status** until the account reports confirmation. Open the transaction link when available. The recipient checks their own notes and claims the payment. Each claim has its own fee and confirmation.

If a wallet request closes without a clear result, choose **Check status** before trying again. A lost response can follow a successful signature. If the check fails, new transfers, merchant checkout and recallable payments stay blocked. If the account refreshed but the transaction lookup failed, the panel shows the updated balance. Check status again for the receipt.

To match a USDCx payment across browsers, expand **Recent confirmed USDCx payments**. Compare the note ID under the sent amount with **Note ID** in the corresponding row of Dynamic’s **Confirmed activity**.

The panel imports the wallet SDK on **Connect to Miden**. It reads the account on connection and when the user chooses **Check status**. If Guardian confirms a payment before the node reports its block, **Check status** can add the transaction link once both sources identify the same transaction. If the account read fails, the last known balance stays visible. The open session tracks the original operation after an ambiguous submission. After a reload, check account activity before repeating a payment. [Shared wallet panel](shared/WalletPanel.tsx) · [SDK integration reference](../sdk/README.md)

If Guardian’s reply is lost after the wallet signs, the review shows the original proposal ID and **Resume signed approval**. This action checks that proposal and can resend its existing signature. In the Dynamic demo, a private payment also reuses the note file already saved for that review. **Cancel** closes the review. After a reload, use the saved operation handle to check its status. [Approval and operation recovery](../sdk/guides/recovery.md#recover-an-operation-after-a-reload)

The host controls login, wallet changes and logout. The panel aborts its binding when the selected address or provider changes or when the component unmounts. A Guardian grant ending leaves the host login available. The panel shows the last known balance and lets the user choose **Reconnect to Miden** to reopen the same account. If the Ethereum wallet changes accounts or disconnects, the panel clears the balance and saved Miden account choice. Two embedded wallets assigned to the same email can have different signing keys and Miden accounts. For a cross-connector recovery check, select the same external signing address and Miden testnet service in both apps.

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

Use the [versioned verification workflow](../CONTRIBUTING.md#prepare-a-private-candidate) to create a local archive. Follow the [checklist](../scripts/release/checklist.md) for tests requiring wallets. The [changelog](../CHANGELOG.md) records the SDK changes. The results below apply to the version and digest in each entry.

### Development build 0.24.0-dev.5

On 21 December 2026 two disposable viem 2.47.5 wallets used the [reconnection option](../sdk/guides/wallet.md#reconnect-in-the-same-browser) with Guardian 0.22 on Miden Testnet. Chrome 159 ran separate profiles on one Mac with remote proving. The SDK archive from `a08b18b` had SHA-256 `5d8ae32831c17fdd2832630e168f9c18b64bef6567f1bf61025bbedca74ec5b6`.

The [verification workflow](../CONTRIBUTING.md#prepare-a-private-candidate) at `e3853f0` produced the same archive twice after a Dynamic UI fix. All 460 checks passed, including the installed SDK in Vite, Next.js with both bundlers, and the payment example. The separate read-only sync reached Miden Testnet and stopped before looking up an account.

| Connection | Wallet signatures observed |
| --- | --- |
| Create a new account | Four per wallet for discovery, lookup, registration and the session grant |
| Recover on a fresh browser profile | Three per wallet, including discovery and lookup |
| Sign in again on a known profile | One Guardian grant after closing the session or changing the host login ID |
| Reload in the same tab with an active grant | Zero across 11 reloads, including recovery after an interrupted payment |

Both signers used the callback and EIP-1193 paths. A [local fixture](../sdk/tests/reconnect.test.ts) separately checked expiration, revocation, wallet mismatch and a changed signing policy. The [Dynamic fixture](../sdk/tests/dynamic.test.ts) checked that changing the login or losing the connected address stops access.

#### Funded reconnection and recovery

The sender claimed 1 test USDCx in block 2184619. A simulated refusal produced no signature or broadcast. For the next payment the harness discarded the node's successful submission response. After a reload, Gotty found the original 0.001 USDCx payment in block 2184629 about 12 seconds after review. The recipient claimed the note in block 2184637. The sender then paid another 0.001 USDCx in block 2184645 to an independent Miden JS 0.19.2 wallet, which claimed it in block 2184648.

Each approved Gotty operation used one spending signature and one broadcast. A separate RPC check through block 2184652 verified all five transactions. The sender held 0.997622 USDCx, the first recipient held 0.000874 and the native wallet held 0.000881. Fees totaled 0.000623 USDCx.

The wallets signed automatically with test keys. This run did not exercise a physical phone, live Dynamic MFA or an independent developer trial.

### Development build 0.24.0-dev.4

The [Guardian 0.22 upgrade](../sdk/guides/wallet.md#upgrade-from-dev3) keeps the nine public imports and version 1 operation records. On 21 December 2026 the local development archive contained 210 files and occupied 187,421 bytes. Both builds produced SHA-256 `a97c47d15d0ed734fd97a81e9debc0af58db1c31510543abc296cbb53f96dd48`.

| Check | Result |
| --- | --- |
| Simulated payments | MockChain and the Guardian fixture covered both EVM signing and [dedicated proposal approval](../sdk/tests/submission-recovery.test.ts). After losing the submission response, the wallet recovered the original transaction and block with one approval. |
| Installed consumers | Chrome ran the guide with both EVM inputs and proved a private claim locally on MockChain. Next.js passed with Turbopack and webpack. |
| Read-only testnet | The [public Guardian](https://guardian-testnet.openzeppelin.com/status) reported 0.22.0 with v2 sessions. The installed SDK synced Miden Testnet and verified the fee asset in Chrome. The [test](../sdk/tests/browser/testnet.test.mjs) stopped before account lookup. |
| Funded testnet wallets | Two fresh EVM signers completed a public payment and recovered the original receipt after a lost response. An independent Miden client claimed a second payment. |
| Physical wallets and developer trials | Skipped for this build. The phone and MFA results below belong to dev.3. Its [trial ZIP](../trials/first-payment/README.md) cannot connect to Guardian 0.22. |

#### Funded payments with Guardian 0.22

On 21 December 2026 the browser harness used the archive from commit `3919de7` in isolated Chrome 159 profiles on one Mac. Each of two disposable viem 2.47.5 signers recovered its own account through both a typed-data callback and an EIP-1193 test provider. Gotty used remote proving. All amounts are test USDCx.

| Action | Observed result |
| --- | --- |
| Fund the sender | The official faucet issued one public note for 1. The sender claimed it and paid 0.000126 in fees. |
| Decline a review | The test signer simulated wallet error 4001. The balance stayed unchanged with no spending signature or broadcast. |
| Recover a payment | A fresh review sent 0.001. The harness discarded the node's successful HTTP response. A clean profile recovered the original transaction and block in 5.9 seconds. The payment had one spending signature and one broadcast. |
| Claim and reopen | The recipient claimed the exact public note in about 13 seconds. A clean profile recovered the same receipt and a net increase of 0.000874. |
| Pay a native wallet | A separate Miden 0.19.2 wallet without Gotty or Guardian claimed a second 0.001 note and retained 0.000881. |

The native wallet's first proof request stopped because the harness blocked the remote prover. The node rejected the locally proved transaction as expired. A direct RPC check found the original note unspent and no recipient transaction. The wallet reopened with the testnet prover and claimed that note once. The sender paid once.

A separate read-only RPC client verified the note inclusion proofs, recipients, asset, amounts and consumption blocks. It matched five confirmed transactions across the three accounts. The balances plus 0.000623 in fees reconciled to the original 1.

A second run used three fresh accounts and remote proving throughout. It completed unattended, including the faucet request, simulated refusal, lost response and recovery. The RPC check again found five confirmed transactions and the same final balances and fees.

### Development build 0.24.0-dev.3

On 14 December 2026, commit `595082d` produced the private testnet archive used below. Its 210 files occupy 186,986 bytes compressed. The SHA-256 of the exact archive is `5ebf322f6f3122ea766523c7911b5987b03b4914ed78be961f7fd7a8342c9647`. The uncompressed tar SHA-256 is `9aeb338399c6119ac39d39009af637e69b25a7035268bb5e3a2920a3341d5edf`. Use the [release checks](../CONTRIBUTING.md#prepare-a-private-candidate) to verify a copy.

#### Live testnet payments

The browser harness used the installed archive, remote proving, Chrome 158 and separate profiles on one Apple silicon Mac. Each fresh session had its own browser storage. The payer used a typed-data signer and recovered through an EIP-1193 provider. The recipient used the reverse order. A separate read-only Miden client checked all five original outputs against the intended recipient, issuer, amount, transaction and note inclusion proof. For each spent note it matched the consumption block to one transaction by the recipient. All amounts below are test USDCx.

| Check | Observed result |
| --- | --- |
| Existing account | The signer recovered a payer created with dev.2. Its 1 USDCx faucet claim landed in block 1980919. After the round trip below, dev.2 and dev.3 reopened both accounts and agreed on the receipts and balances. |
| Lost submission response | The server stored the proposal and then the transaction ID in SQLite. The harness discarded the node’s successful HTTP response to a 0.01 payment. A fresh browser and database connection recovered the exact transaction in block 1981025. The original order had one spending signature and one broadcast. Recovery added neither. |
| Claim and reopen | The recipient claimed that note in block 1981053. A second profile found the same claim ID and block. The balance rose by 0.009874 after the 0.000126 fee. |
| Independent Miden client | A standalone Miden 0.19.0 wallet with its own keystore and local proving used no Gotty or Guardian. It claimed 0.01 in block 1981140 from the payment in 1981123, then returned 0.0025 in 1981156. Gotty claimed the return in 1981231. The native balance was 0.007262 after two fees of 0.000119. |
| Reown | The tester reported MetaMask Mobile 8.23.0 on a physical phone running iOS 27.2.1 over WalletConnect. Miden recorded the claim in block 1981288. A [later run](#phone-rejection-retry-and-authenticator-claim) covered reconnection, rejection and a successful retry. |
| Bread | The full testnet address round-tripped with its `BasicWallet` suffix. Its account ID and note tag matched the public payment. The tester reported automatic claims. Miden recorded consumption in block 1981876. |
| Dynamic | The embedded wallet claimed the original 0.01 note in block 1986624 on a fresh review. After the 0.000126 fee, the balance was 0.009874. The tester confirmed an email code for the spending signature. [Recovery steps](../demo/README.md#checking-an-interrupted-claim) |

The interrupted payment reached the lost response in 31.5 seconds. Reopening and checking the order took 12.4 seconds and three wallet prompts for discovery, lookup and session approval. Claiming took 40.3 seconds, including 7.4 seconds from the proving progress event to saving the transaction ID. Checking that receipt in a new session took 12.6 seconds. These are individual observations with test signers. They do not predict a person’s wallet or MFA time.

In a separate test account, local proving outlasted its approval window before broadcast. The test signer saved the abandonment checkpoints and checked the same candidate until Guardian reported abandonment. The original operation then read as expired. Closing a window never authorizes replacement.

#### Dynamic claim recovery

The initial claim failed during submission. We could not establish the cause, proof mode or challenge history. The original approval expired at block 1981322. Guardian later retained the candidate for reconciliation and released the active slot. A separate Miden RPC read found the note unspent and no recipient transactions through block 1986550. The owner approved a fresh review of the same note. No abandonment request was made.

On 15 December 2026 the new claim confirmed before its deadline of block 1986631. Through block 1986652, Miden showed a single transaction for this recipient since the payment in block 1980986. The journal showed **Replaced** for the original and **Confirmed** for the fresh claim. Both receipt links matched the independent RPC result.

With signing verification required, the tester canceled one connection prompt and then reconnected. The successful connection required three signatures and three verification prompts. The claim added one signature, one verification prompt and one spending authorization. The remote proof stage took 9.3 seconds and submission took 2.5 seconds. The 1087.5 seconds to first receipt included sign-in, manual verification and the investigation. The tester used email for this claim.

#### Phone rejection, retry and authenticator claim

On 15 December 2026 the tester recovered both funded accounts in the Codex browser using Reown `136197a` and Dynamic `e7fd6b4` with the same dev.3 archive. Both accounts started at 0.009874 test USDCx. The phone reconnected through WalletConnect. An earlier request expired without a confirmed phone decision, so we excluded it from the rejection result.

| Action | Observed result |
| --- | --- |
| Decline on the iPhone | The tester confirmed rejecting a fresh request. Reown showed a generic failure. **Check status** cleared it. Neither account changed through block 2013122, after the approval deadline of 2013119. |
| Approve one fresh review | The sender paid 0.001 USDCx in block 2013156. The fee was 0.000126 and the closing balance was 0.008748. |
| Claim with the authenticator | The recipient claimed that exact public note in block 2013232. The fee was 0.000126, the net credit was 0.000874 and the closing balance was 0.010748. |
| Recover in Brave | The same two Miden accounts, balances and payment history returned on the same Mac. Reown showed the matching note ID. Dynamic showed both claim amounts without transaction links. Neither wallet showed pending notes. |

During earlier connection checks, the tester canceled a challenge, delayed verification and retried after a repeated code failed. In the successful Codex session, the tester confirmed using an authenticator app for all three recovery signatures and again for **Authorize this note claim**. The app counted four signing prompts and one payment authorization. Recovery took 66.3 seconds, remote proving 7.8 seconds and submission 2.2 seconds. The 912.2 seconds to first receipt included the phone checks and user pauses.

An independent Miden RPC check matched the public P2ID note, inclusion proof, sender, recipient, issuer, amount and both transaction IDs. The note was consumed in the claim block. From the rejection check through block 2013500, including recovery in Brave, there was exactly one send and one claim. The combined balance fell by the two fees, 0.000252 USDCx.

Brave started signed out of Dynamic but already connected to the selected Ethereum account in Reown. Dynamic recovery took 64.4 seconds with three signing prompts and zero payment authorizations. On 16 December we [closed Phase 2 for dev.3](../sdk/PLAN.md#first-release-decision) and skipped the additional test with a fresh phone pairing on a second computer. This run establishes recovery across browsers on one Mac.

#### Reproduction and limits

Node 22.13.0, 24.22.3 and 26.12.0 each passed 290 SDK tests, five release checks and 251 bidirectional TypeScript checks across nine entry points. Every uncompressed tar matched. Node 22.23.3 and 26.12.0 used zlib 1.2.12 and produced the exact candidate. Node 22.13.0 and 24.22.3 used different zlib builds and yielded a second gzip checksum, `bd8e5196ca0d2ade8799b6a1a905e36e5505ea1d3c347c745152015830cc8726`. The original compressed archive remains the wallet test artifact.

The [order test](../sdk/examples/durable-orders/README.md) covers storage failure, a refused spending prompt, conflicting writes, a routed recipient and recovery after losing the response. The [Next.js tests](../sdk/tests/browser/next.test.mjs) exercise both wallet inputs on Turbopack and webpack. They check refusal, reload and the real WASM client's cleanup when a local fixture rejects its genesis request. The separate Vite test syncs the live network. The [Dynamic tests](./tests/dynamic.browser.mjs) simulate sign-in changes, canceled and delayed verification, retry, a submission failure and an expired approval. To repeat the [live signing test](../demo/README.md#check-signing-verification), use a sandbox account with an enrolled authenticator. Keep raw transaction records and wallet details in private evidence.

### Development build 0.24.0-dev.2

This private build reorganizes the [SDK internals](../ARCHITECTURE.md). The nine public import paths, version 1 operation handles and saved note formats stay the same. [Build and verify the archive](../CONTRIBUTING.md#develop-and-package) · [Beta plan](../sdk/PLAN.md)

On 14 December 2026, Node 22.23.3 and 26.12.0 produced identical archives from commit `fa42ced`. The 184,830-byte package contains 207 files. Its SHA-256 is `8f585dec6d557666d6d57a805878c462449ac2e09e3f25a671b68090f0641ad1`.

| Check | Result |
| --- | --- |
| Clean checkout | `npm run verify -- --testnet` started without `sdk/dist`. All 374 checks passed on Node 22, including 282 SDK tests, 37 demo and example checks, 3 installed-package checks, 51 checkout checks and 1 live sync. All 282 SDK tests also passed on Node 26. |
| Upgrade from dev.1 | Rebuilding over dev.1 matched the clean output. Packaging over the intermediate build `8830f7d` also produced the exact archive above. A separate comparison of all nine entry points matched all 54 runtime exports and passed 251 TypeScript compatibility checks in both directions. An installed app compiled the guide with strict TypeScript under both Bundler and NodeNext module resolution. |
| Recovery across versions | On a local chain with simulated Guardian responses, an app paid through dev.1 and recovered the exact receipt through dev.2 after the recipient spent the note. Both the EIP-1193 provider and typed-data signer took one spend signature per payment. Other checks restored signed private payments and swap offers. A new session could read a candidate checkpoint without inheriting the first session's authority to request abandonment. |
| Checkout across versions | In separate Chrome runs, a dev.1 wallet and a dev.2 merchant passed 53 checks, and the reverse pairing passed the same 53. Switching wallet versions on reload recovered the original receipt and private note bytes without another approval. These runs used a simulated chain. |
| Next.js 16.4.6 | All package files matched after both `npm install` and `npm ci`. Chrome handled a declined prompt through both wallet inputs on first load and reload with Turbopack and webpack. The eight runs left no listeners or databases behind. Webpack warned about top-level await in the upstream Miden client. |
| Live testnet reads | Chrome checked Guardian status and synced Miden. It stopped before account lookup and removed the temporary database. |

The [funded send, claim and recovery](#development-build-0240-dev3) used the subsequent dev.3 archive.

### Development build 0.24.0-dev.1

This build kept the dev.0 operation format. Progress and account notifications are independent of payment results. A storage checkpoint still has to succeed before approval or submission. If your app reads the account while a payment holds it, handle `account_busy` and check again once the operation settles. [Checkpoint and recovery guide](../sdk/guides/recovery.md) · [Build and check the archive](../CONTRIBUTING.md#develop-and-package)

On 13 December 2026, Node 22.23.3 and 26.12.0 produced the same 175,638-byte archive from commit `4de250e`. Its SHA-256 was `54f3ef9a8ec72be53d34f7a8301235cd334a4ad624ebb56217d5660c0350b3bd`. All 159 files matched after both `npm install` and `npm ci` in a separate Next.js app.

| Check | Result |
| --- | --- |
| Clean checkout | `npm run verify -- --testnet` started without `sdk/dist`. All 362 checks passed on Node 22, including 270 SDK tests, 37 demo and example checks, 3 installed-package checks, 51 checkout checks and 1 live sync. The 270 SDK tests also passed on Node 26. |
| Receipt recovery | In a separate integration check, an app ran the packaged payment guide on a local chain with a test EIP-1193 provider and a typed-data signer. In both runs the app closed before it could save the receipt. The payer reopened the wallet and recovered the same receipt after the recipient spent the note. Each payment took one spend signature. The [repository test](../sdk/tests/first-payment.test.ts) covers the typed-data signer with the guide in this checkout. |
| Live testnet reads | Chrome checked Guardian status, synced Miden and stopped before account lookup. The temporary database was removed. |
| Next.js 16.4.6 | With both Turbopack and webpack, Chrome handled a declined first prompt through an EIP-1193 provider and a typed-data signer on cold load and reload. All eight cases left no listeners or databases behind. Webpack warned about top-level await in the upstream Miden client. |

**The next check** is a funded send and claim through the live Guardian, followed by recovery in a fresh browser. All transactions below were made with earlier builds. [Beta plan](../sdk/PLAN.md)

### Development build 0.24.0-dev.0

On 12 December 2026, a clean build reproduced the same 170,037-byte archive as the working tree. Its SHA-256 was `089d3e365793b814eae5e998967e618d3f9cdd0a88c5eb70157aa990f483f79b`. All 149 package files matched after both `npm install` and `npm ci` in an external Next.js app. The eight entry points from 0.23.0 retained all their named exports. [Build and check the archive](../CONTRIBUTING.md#develop-and-package)

| Check | Result |
| --- | --- |
| Live testnet reads | Chrome synced Miden 0.19.0, checked the fee asset and Guardian status, stopped before account lookup and removed its temporary database. The service reported Guardian 0.20.0 with v2 sessions. The upgraded RPC reader also matched both account IDs and transaction IDs from the [earlier public payment and claim](#public-checkout-through-reown-in-080) at blocks 1644585 and 1644633. |
| First payment on a local chain | The [quickstart](../sdk/guides/first-payment.ts) ran with a typed-data signer, a test token, simulated Guardian responses and a local proof. It saved the proposal before approval and the transaction ID before submission. After the recipient spent the note, a reconnected payer recovered the exact transaction and block with one spend signature in total. |
| Local claim in Chrome | A [fresh browser store](../sdk/tests/browser/claim.js) imported the same private file twice and showed one note. One EVM spend signature and a local worker proof credited 10,000 test-token units on MockChain. The SDK matched the committed transaction and block, then removed the session store. Browser requests outside the local app were blocked. |
| App integration | An empty Vite app compiled the guide without React, Dynamic or the Miden wallet adapter. Both wallet inputs derived the same owner in Chrome. Dynamic, Reown, Privy and checkout production builds passed. Next.js 16.4.6 built with Turbopack and webpack, and both handled a declined first prompt on cold load and reload. Webpack warned about top-level await in the upstream Miden client. |
| Regression tests | 244 SDK tests, 2 connector tests, 30 example browser checks and 51 checkout checks passed. Both clean-install browser tests and the live sync check also passed. |

### A faucet claim proved on the device in 0.23.0

A fresh test wallet connected through EIP-1193 and opened a Miden account with `proving: 'local'`. The official testnet faucet funded a public P2ID note of 0.000201 USDCx in block 1778448. The wallet reviewed a fee of 0.000126 USDCx and signed the claim once. Its browser worker generated the proof with access to same-origin assets. The browser blocked access to remote proving services. [Choose the prover](../sdk/guides/wallet.md#generate-the-transaction-proof-on-the-users-device)

Miden included the claim in block **1778467**. The RPC confirmed the original note’s inclusion, its nullifier at the claim block and the account commitment. The account nonce advanced from 0 to 1 and its vault held **0.000075 USDCx**. A second browser profile recovered the account and matched the original receipt and balance. The two profiles together submitted the transaction once. [Claim on Miden testnet](https://testnet.midenscan.com/tx/0xaf598239f13188d732051820f04d38890e859146ed3b9b280a2dfc72d1172cad) · [Recover an operation after a reload](../sdk/guides/recovery.md#recover-an-operation-after-a-reload)

The live claim used a dedicated test EOA through the provider API. The Dynamic, Privy and Reown examples expose the same choice when opening a session. Production builds of Next.js 16.4.6 with webpack and Turbopack each generated a synthetic proof in Chromium while the page remained responsive. [Set up the wallet connectors](#run-a-connector) · [Use the SDK with Next.js](../sdk/guides/wallet.md#nextjs-app-router)

An external app downloaded the 159,234-byte archive from the private release and verified its SHA-256. All 126 package files matched after `npm install`, a clean `npm ci` and another clean install with the optional Miden wallet adapter. Strict TypeScript checked both EVM signing interfaces and the funding and recovery API and local proving. The base SDK loaded with Dynamic absent. The SDK passed 233 unit and integration checks, 51 packaged dapp browser checks and three live cancellation and storage checks. Chromium also passed 30 example host checks. [Download the private release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.23.0)

### Two recoverable USDCx notes on testnet in 0.22.0

The Reown example funded two public P2IDE notes using an existing account. The recipient claimed A after its recovery block 1778760. The recipient remains eligible after that height until one account consumes the note. The sender opened a fresh Privy profile with the original external EVM wallet and imported the funding record for B. The RPC showed that B was unspent at block 1778821, before its recovery height of 1778871. A separate Miden MockChain test exercised the refusal to recover early. [Send and recover a payment](../sdk/guides/payments.md#send-a-public-payment-the-sender-can-recover)

| Action | Amount in USDCx | Fee in USDCx | Acting account nonce | Balance after the action | Testnet receipt |
| --- | ---: | ---: | --- | ---: | --- |
| Reown sender funds A | 0.001400 | 0.000126 | 3 → 4 | 0.248096 | [Block 1778520](https://testnet.midenscan.com/tx/0x22bad2cf52dd70fd8afc24f1d75f70aa8cf3af131abe6b5eed635b8dff46b747) |
| Reown recipient claims A | 0.001400 | 0.000126 | 2 → 3 | 0.251022 | [Block 1778798](https://testnet.midenscan.com/tx/0xa3acb750182d1f7a0c9333faa1976e243574e572dfdfecdac2155d1e0fc0a260) |
| Reown sender funds B | 0.001700 | 0.000126 | 4 → 5 | 0.246270 | [Block 1778819](https://testnet.midenscan.com/tx/0xb29842af15e0490b4603c90c270b17ed62a25f55cfb1758fbb13ea366c587b1b) |
| Privy sender recovers B | 0.001700 | 0.000126 | 5 → 6 | 0.247844 | [Block 1779000](https://testnet.midenscan.com/tx/0x6d7c68c406dc4a88d653c0537dd5636e384e93c54e574be762c78352468e4119) |

For both notes, independent RPC reads matched the funding transaction, Merkle inclusion path, spending transaction and nullifier height. The accounts paid 0.000504 USDCx in combined fees. The recovered profile matched the original funding and recovery receipts for B, and recognized both notes as spent, with zero further spending signatures. Four earlier signed funding attempts during test setup expired or were discarded. Reconciliation found zero on-chain transactions and fees for those attempts. [Look up an operation](../sdk/guides/recovery.md#recover-an-operation-after-a-reload)

An external app downloaded the 155,433-byte archive from the private release and verified its SHA-256. All 118 package files matched after `npm install`, a clean `npm ci` and another clean install with the optional Miden wallet adapter. Strict TypeScript checked both EVM signing interfaces and the funding and recovery API. The base SDK loaded with Dynamic absent. The SDK passed 229 unit and integration checks, 50 packaged dapp browser checks and three live cancellation and storage checks. Chromium also passed 29 example host checks. [Download the private release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.22.0)

### Recovering an expired operation from Reown and Privy in 0.21.0

Two funded accounts each authorized a small testnet payment and deliberately stopped before proving. This left a Guardian candidate with an expiring approval. A Reown host inspected each original operation. The first resolved through Guardian's retry policy. For the second, the owner reviewed the active queue and authorized one abandonment request after the approval expired. [Run the owner recovery](../sdk/guides/recovery.md#resolve-an-expired-guardian-candidate)

| Testnet case | Signed block interval | What the second device verified | Confirmed nonce and USDCx |
| --- | --- | --- | --- |
| Guardian exhausted its retries | 1662024–1662056 | `retained` with reason `retry_exhausted`. The owner sent zero maintenance requests. | 3 and 0.249622 at block 1663167 |
| Owner requested abandonment from Reown | 1664324–1664356 | Guardian returned HTTP 202 with `pending`. Privy later reported `abandoned` for both the prepared and acknowledged checkpoints. | 2 and 0.249748 at block 1664385 |

The second case used one spending signature to create the candidate, then one separate EIP-712 maintenance signature and one request from Reown. Privy signed in with SIWE in a separate profile and reconciled both files with zero maintenance signatures or maintenance requests. An independent account proof at block 1664424 matched the original Guardian head. The queue was empty, accepted new submissions and recorded `client_abandoned`. Both cases had zero transactions in their signed intervals and paid zero on-chain fees.

The installed Reown example also recognized a previously landed funding operation and a different operation whose nonce had been used, with zero spend signatures or maintenance requests. The landed operation linked to its original transaction. The SDK passed 201 tests, 50 packaged browser checks and three live cancellation and storage checks. Chromium exercised switching wallets during both IndexedDB checkpoint writes. [Original funding receipt](https://testnet.midenscan.com/tx/0xdbe1584b31675bdcbf1e6d93480109b2fa6fe25d3a79589e67a291033a7ec1ee) · [Browser checks](../CONTRIBUTING.md#browser-regression-on-testnet)

An empty external app downloaded the 147,038-byte archive from the private GitHub release and checked its SHA-256. All 112 installed files matched after `npm install`, a clean `npm ci` and a second clean install with the optional Miden wallet adapter. Strict TypeScript checked both EVM connector contracts and the three candidate recovery methods. The core and dapp entries loaded with Dynamic absent. All 17 Chromium example checks passed. [Private release and archive](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.21.0)

### A private non-fungible transfer from Privy to Reown in 0.20.0

A sender signed in to Privy via SIWE with an external Ethereum test wallet, selected one piece from the Miden vault and funded a private P2ID note. The host saved the sender's original file and operation before opening the spending prompt. After confirmation, the sender checked the recipient and delivered the note. A separate recipient using Reown AppKit with an injected EIP-6963 test wallet checked the issuer, full vault key and value against its order before claiming. Each transaction used one spending signature and one submission. [Try the send](#send-one-private-non-fungible-asset) · [Try the claim](#claim-one-private-non-fungible-asset)

| Action | Account nonce | Pieces in vault | USDCx balance | Fee in USDCx | Transaction |
| --- | --- | --- | --- | --- | --- |
| Privy funds the note | 2 → 3 | 1 → 0 | 0.249748 → 0.249622 | 0.000126 | [Block 1661192](https://testnet.midenscan.com/tx/0xdbe1584b31675bdcbf1e6d93480109b2fa6fe25d3a79589e67a291033a7ec1ee) |
| Reown claims the piece | 1 → 2 | 0 → 1 | 0.249874 → 0.249748 | 0.000126 | [Block 1661242](https://testnet.midenscan.com/tx/0xac6ffd72cb22f56f920409027c41d66f6b89411e2f0fb21ed6b25c8b445063a9) |

A second sender profile opened the same account through Reown and imported the portable backup. It recovered the original transaction and block and reproduced the recipient file and order byte for byte, with zero spending signatures. The recipient reopened its account and read the complete piece in its confirmed vault. Independent reads matched both Guardian account commitments against Miden RPC, verified the note's inclusion in the funding block and its consumption in the claim block. [Portable sender backup](../sdk/guides/private-notes.md#send-one-private-non-fungible-asset)

The same archive passed 159 SDK tests, 50 packaged browser checks and three testnet cancellation and storage checks. Four Chromium recovery cases covered old and new browser stores, a partially unavailable store and a fallback through file import. Next.js 16.4.6 production apps built with Turbopack and webpack each recovered the same funded account on first load and reload with zero spending signatures. [Run the browser checks](../CONTRIBUTING.md#browser-regression-on-testnet)

An empty app downloaded the 136,498-byte archive from private GitHub and verified its SHA-256. Both `npm install` and `npm ci` reproduced all 102 files. With strict TypeScript it exercised the EIP-1193 and typed-data connection contracts, the send and claim reviews, restoration and the funding receipt. The ESM entries loaded with Dynamic absent. A separate install also loaded the optional Miden wallet adapter 0.17.8. [Private release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.20.0)

### A private non-fungible claim in 0.19.0

A test issuer created one standard non-fungible asset and sent it in a private P2ID to an existing Privy account. The recipient signed in with SIWE using an external Ethereum test wallet. The host compared the original note with the issuer, vault key and value supplied separately by the order before asking for approval. [Run the claim](#claim-one-private-non-fungible-asset)

| Testnet operation | Account nonce | USDCx before → after | Fee in USDCx | Confirmation |
| --- | ---: | ---: | ---: | --- |
| Issuer funds the private note | 0 → 1 | 1.000000 → 0.999881 | 0.000119 | [Block 1654174](https://testnet.midenscan.com/tx/0xc8c354b133126db5c45cdcaecb2ed7ee7d8afdde4e824c4ff817dad963565b07) |
| Privy claims the piece | 12 → 13 | 0.020488 → 0.020362 | 0.000126 | [Block 1654210](https://testnet.midenscan.com/tx/0x1550ba0efe59f08cc0e924562fd2349ec53ccd07341ea1927bf401db94440769) |

The issuer's first proof arrived after its transaction expired. A chain check covered the expired window before the issuer rebuilt the funding request with the original note. The issuer submitted once and paid one fee. The recipient made one spending signature and one submission. During the run, the recipient verified inclusion and consumption of the note, all eight limbs of the new vault entry and the existing balance of 1 GOTTY. The table links the public transactions. [Issuer's testnet funding](https://testnet.midenscan.com/tx/0x1c4e8c1a1cfde8b5be579cacf09a28674df37465c33273b0c61e518cbeed39ac)

A second, clean Chromium profile signed in to the same Privy account and imported just the saved operation handle. It recovered the same transaction, block and vault entry with zero spending signatures or submissions. The claim used the packaged SDK with Guardian 0.20.0. The package also passed 152 SDK tests, 50 browser checks and three testnet cancellation and storage checks. [Reopen a saved operation](../sdk/guides/recovery.md#recover-an-operation-after-a-reload)

A fresh app downloaded the 133,226-byte archive from private GitHub. Its SHA-256 matched the package used in testnet. Both `npm install` and `npm ci` installed all 98 files byte for byte. The consumer type-checked both EVM connection paths and the new claim API. It also loaded the optional Miden wallet adapter 0.17.8 in a separate installation. [Private release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.19.0)

### Non-fungible inventory in Reown and Privy

Two independent browser profiles used the 0.18.0 package on testnet. Reown paired with WalletKit over the live relay and displayed an empty non-fungible vault at account nonce 19. Privy signed in with an external Ethereum wallet and displayed an empty vault at nonce 12. After Reown disconnected, Privy refreshed the same account with the same Guardian grant. Both hosts cleared their inventories at logout. Each made three EVM signatures to open its own grant and zero spending signatures. Independent reads deserialized both Guardian account states, matched their commitments against Miden RPC and enumerated the vaults.

In a separate local browser run, two synthetic collections carried the same `alice` value. The host displayed `alice.miden` only for the pinned issuer, decoded a 21-character label and kept the full keys and values of the other pieces on screen. Updating the account, removing the piece and switching wallets each retired the previous display. These positive name cases use assets constructed with Miden 0.17.8. [Run the inventory](#read-non-fungible-assets-in-the-wallet) · [Published name vector](https://docs.miden.name/docs/miden-name/registry-and-ownership/)

### A private two-currency payment from Reown to Privy in 0.18.0

A funded Reown account created one private P2ID for a Privy recipient containing 1,000 USDCx base units and 1 GOTTY. Both hosts used the same SDK archive. Reown AppKit 2.0.0 paired with a separate WalletKit 1.7.0 client over the live relay. The sender saved its private note and operation handle before signing. After verifying the funding receipt, it released the original note file to the selected recipient. [Run both sides of the payment](#send-and-deliver-one-private-note-with-several-currencies)

| Testnet operation | Account nonce | USDCx before → after | GOTTY before → after | Fee in USDCx | Confirmation |
| --- | ---: | ---: | ---: | ---: | --- |
| Reown funds one private note | 18 → 19 | 9.122732 → 9.121606 | 1,250 → 1,249 | 0.000126 | [Block 1652537](https://testnet.midenscan.com/tx/0xf3ad86b3b08e3a88c4d6fcffc9a94ad237e4cfb275a1c3565fc6e13919a5f58e) |
| Privy claims both assets | 11 → 12 | 0.019614 → 0.020488 | 0 → 1 | 0.000126 | [Block 1652571](https://testnet.midenscan.com/tx/0x8337da298fbb1f20123731e3c296e0ba20961806beb508d544325a8fbaceb090) |

A fresh Reown browser profile opened the same sender account and imported its portable backup. It recovered the original transaction and block and downloaded byte-identical recipient data with zero spending signatures. The Privy host used React Auth 3.52.1 and SIWE with an external Ethereum test wallet. It checked the note, the two credits and the fee before authorizing the claim. Each financial operation used one spending signature and one submission. Independent RPC reads verified the account commitments on both sides, the note's Merkle proof and its consumption in the claim block. [Sender recovery](../sdk/guides/private-notes.md#send-one-private-note-with-several-fungible-assets) · [Recipient review](../sdk/guides/private-notes.md#claim-one-private-note-with-several-fungible-assets)

The package passed 146 SDK tests, 50 packaged browser checks and three testnet checks for cancellation and storage failure. On a local ledger a second EVM session restored a published approval after the first lost Guardian's response and funded the original note using that signature. Another run changed the account while a wallet prompt was open and stopped the superseded payment before publication. A clean consumer built all four Vite routes. Next.js 16.4.6 hosts using Turbopack and webpack each recovered the historical 8.999748 USDCx account on a cold visit and after reload. [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router)

A fresh Privy browser profile signed in again and recovered the claim transaction and block from its saved operation handle. Reading the receipt required zero spending signatures. An empty app downloaded the 130,406-byte archive from private GitHub, verified its SHA-256 and reproduced all 98 files with `npm install` and `npm ci`. It type-checked the native SDK and repeated the installation with the optional Miden wallet adapter 0.17.8. [Verified release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.18.0)

### Reading fungible balances in 0.17.0

A React checkout on a second origin used the official Miden `useWallet().requestAssets()` hook to read balances from two existing testnet accounts. Each wallet session declined two requests and approved a third. The host made one vault read per approved request. Each read checked the account against the Miden RPC and Guardian's canonical state and queue. The checkout received the faucet address and exact integer amount for each fungible asset. [Try the example](#read-fungible-balances-with-the-miden-react-walletprovider) · [SDK integration](../sdk/guides/react.md#share-fungible-balances-with-usewallet)

| Wallet session | Confirmed account nonce | USDCx | GOTTY |
| --- | ---: | ---: | ---: |
| Reown, first profile while the second was connected | 18 | 9.122732 | 1,250 |
| Reown, second profile after the first signed out | 18 | 9.122732 | 1,250 |
| Privy, external wallet after SIWE | 11 | 0.019614 | — |

The two Reown profiles paired the same WalletKit signer over the live relay and opened separate Guardian grants. Each profile needed three opening signatures. The first signed out with a successful Guardian logout. The second read the same vault with its existing grant. Privy authenticated a separate external test wallet with SIWE and three opening signatures. Across all three sessions the approved reads required zero EVM signatures, submissions, fees or Guardian key rotations. The account commitments stayed unchanged.

We ran the Bridge Portal balance reader and the Playground's asset importer locally against the rows received by the checkout. Both recognized the issuers and exact amounts. An additional synthetic case preserved `9007199254740993` base units. The Portal also retained the unlisted GOTTY faucet alongside USDCx. [Bridge Portal reader](https://github.com/0xMiden/bridge-portal/blob/0ccf995aa6f41255a81501fac587900a28781201/src/bridge/miden-balances.ts#L36-L93) · [Playground importer](https://github.com/walnuthq/miden-playground/blob/4877202b83516a3326b643291ae7814de65b6755/apps/web/hooks/use-accounts.ts#L210-L248)

The package passed 143 SDK tests, 50 packaged browser checks and three testnet checks for cancellation and storage failure. Chromium and WebKit used a returned faucet address for both a public send and a private claim with a simulated ledger. An independent clean consumer compiled the React example directly from the packed README and built all four Vite routes. Next.js 16.4.6 hosts using Turbopack and webpack each recovered the historical 8.999748 USDCx account on a cold visit and after reload. [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router)

An empty app downloaded the 123,686-byte prerelease from private GitHub and verified its SHA-256. Both `npm install` and `npm ci` reproduced all 94 files, first with the base SDK and then with the optional Miden wallet adapter 0.17.8. The app type-checked the native balance API and loaded the balances-only adapter during server rendering. [Verified release](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.17.0)

### A private two-currency claim in 0.16.0

A reference Miden wallet sent a single private P2ID containing 0.001 USDCx and 1 GOTTY to an existing Reown account. The recipient opened the 0.16.0 example through the live WalletConnect relay and supplied the original note file. Entering the currencies in reverse order still produced a review in the note's original order. Declining the first disclosure used zero financial signatures. Accepting it and authorizing the reviewed claim used one spending signature, one Guardian proposal and one transaction submission. [Run the example](#claim-one-private-note-with-several-currencies)

| Testnet operation | USDCx before → after | GOTTY before → after | Fee paid in USDCx | Confirmation |
| --- | ---: | ---: | ---: | --- |
| Reference wallet sends the note | 0.998643 → 0.997524 | 1 → 0 | 0.000119 | [Block 1651109](https://testnet.midenscan.com/tx/0x8759c75a0410ae5efeb0601f93ca53190de0b8d4509e7a6a11622f7483824e53) |
| Reown account claims both currencies | 9.121858 → 9.122732 | 1249 → 1250 | 0.000126 | [Block 1651214](https://testnet.midenscan.com/tx/0x7250ef6aa07dd6207b0983446e00ffc3d9c4929ed7b9d6a54038ffccf98e9f4f) |

The testnet RPC verified the original note's Merkle proof, its consumption in the claim block and the recipient's account commitments before and after the claim. A fresh Chromium profile paired the same external wallet, opened its own Guardian session and imported only the saved operation handle. It recovered the same transaction and block with three account-opening signatures, zero spending signatures and zero submissions.

The first local execution on the reference sender expired while the test runner compared a JavaScript number with a bigint. It incurred zero fees. The runner verified the expiry and the unchanged account on-chain before signing the same backed-up note again. The second execution was the only funding submission.

The package passed 129 SDK tests, 50 packaged Chromium checks and three browser checks on testnet. The SDK tests also covered a two-currency claim above JavaScript's safe integer limit and competing Guardian proposals returned in either order. The four Vite example routes built from a clean consumer. Next.js 16.4.6 hosts recovered a historical account on a cold visit and after reload using both Turbopack and webpack. [Native claim API](../sdk/guides/private-notes.md#claim-one-private-note-with-several-fungible-assets) · [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router)

A clean app downloaded the 116,710-byte archive from private GitHub and verified its SHA-256. Both `npm install` and `npm ci` reproduced all 88 files with the base SDK and with the optional Miden wallet adapter 0.17.8. The app type-checked both claim APIs, including an amount above the safe integer limit, and loaded the optional adapter during server rendering. [Verified release archive](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.16.0)

### Recovering a private merchant payment with Miden WalletProvider in 0.15.0

The React checkout recovered the private Privy payment to a Reown merchant originally made in 0.11. The merchant restored its invoice ID and terms from its billing record. The payer opened the same testnet account from a copy of the historical browser profile using its EVM typed-data signer. The three opening signatures authorized account access. Repeating `requestSend` with the original invoice returned the same funding transaction in block 1647243. The testnet RPC also verified the recipient's claim in block 1647272. The recovery produced zero spending signatures, new approvals or submissions. [Original payment](https://testnet.midenscan.com/tx/0x625cf51fcc9c079f493f1f3deabb5c5f4f5cae1ce4849a71e5134263ec8840da) · [Recipient’s claim](https://testnet.midenscan.com/tx/0x4a0f99460945bcff6535f76e0e38ee6539ec916670a0917c9847c41c3dee4784)

The old checkout still held its acknowledged copy. The React checkout started with an empty inbox for the receiving account. Reading status, waiting for inclusion and declining a delivery left that inbox empty. Choosing **Receive private note** and approving delivery saved one file under the intended invoice. The downloaded bytes matched the original. The payer's account commitment stayed the same throughout. [Run the merchant checkout](#pay-a-merchant-privately-with-the-miden-react-walletprovider)

New purchases and interrupted deliveries ran against a local ledger in Chromium and WebKit. Two receiving accounts on the same origin used the same payer and invoice UUID. Each could download its own file. Switching between hex and Bech32 for the same account recovered the same invoice. An upgraded wallet host also served the original 0.11 and 0.14 checkouts. A 0.15 checkout that requested a pinned recipient stopped before sharing the payer address when connected to either older host. [Merchant integration](../sdk/guides/react.md#pay-a-merchant-privately-with-usewallet)

The package passed 127 SDK tests, 50 packaged Chromium checks and three browser checks on testnet. A clean Vite app built all four example routes. Next.js 16.4.6 hosts using Turbopack and webpack each recovered the historical account on a cold visit and after reload. [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router)

An empty ESM app downloaded the 114,028-byte archive from private GitHub. Both `npm install` and `npm ci` reproduced all 88 files, first with the base SDK and then with the optional Miden wallet adapter peer at 0.17.8. The merchant adapter loaded during server rendering and exposed private delivery when configured with a receiving account. [Verified release archive](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.15.0)

### A private payout with Miden WalletProvider in 0.14.0

A Reown AppKit user funded a private P2ID for 0.001 USDCx through the live WalletConnect relay. The sender saved the original note file before signing. Using its own signed output, the sender also reconstructed the serialized `Note` for the receiving app. In a separate browser profile, Privy authenticated the recipient's external Ethereum wallet with SIWE. The example used Miden React 0.17.8's `useWallet().requestConsume` to claim the serialized note. [Run the two-origin example](#claim-a-private-payout-with-the-miden-react-walletprovider)

| Testnet operation | USDCx balance before | USDCx balance after | Network fee | Confirmation |
| --- | ---: | ---: | ---: | --- |
| Reown funds the private note | 9.122984 | 9.121858 | 0.000126 USDCx | [Block 1649409](https://testnet.midenscan.com/tx/0xf6b347649f1dc87d77f89d2eb7b46cf21f48fb3bee4d89fd72ee5d64f4fa9df4) |
| Privy claims the same note | 0.018740 | 0.019614 | 0.000126 USDCx | [Block 1649433](https://testnet.midenscan.com/tx/0xf9be77fa460401d88ca01464e20fd57f65fb20bd654eb579d066d5444e3bf55f) |

The merchant saved its request ID before sharing the bytes. Both wallets signed one spend each and kept their signer policies. The RPC confirmed both account commitments, Merkle inclusion of the private output and its nullifier in the claim block. Reown signed three account-opening messages. Privy signed one SIWE login and three opening messages on each of two visits. After a reload and a fresh access grant, the merchant recovered the original transaction and block from its request ID with zero additional spend signatures, proposals or file transmissions. [Sessions on two devices](../sdk/guides/wallet.md#use-the-same-account-on-two-devices)

In the local browser tests, entering 999 for a note worth 1,000 produced a durable rejection. Correcting it kept the first request ID and obtained one approval for the new request. When the original outcome was uncertain or the host had lost its journal, the example kept the original request. Chromium and WebKit also recovered the receipt after a reload and migrated the earlier payout records. With a 0.12 or 0.13 host, the example could claim a standard note file. A serialized `Note` required the 0.14 host. [Claim and recovery states](../sdk/guides/react.md#claim-a-private-payout-with-usewallet)

The package passed 118 SDK tests, 48 Chromium checks and three browser cancellation and storage checks on testnet. The Vite examples built all four routes, and both connection snippets in the SDK guide passed strict TypeScript checking. Next.js 16.4.6 hosts built with Turbopack and webpack. In each, a cold visit and a reload reached the wallet action with zero Miden service requests, WASM requests or signatures. Activating that action recovered the historical account with 8.999748 USDCx and three Guardian authentication signatures. These four reads submitted zero transactions. [First balance in an EVM app](../sdk/guides/wallet.md#connect-an-existing-wallet)

A fresh ESM app downloaded the 111,494-byte release asset from private GitHub. Both `npm install` and `npm ci` reproduced all 86 files byte for byte, first with the base SDK and then with the optional Miden wallet adapter peer at 0.17.8. The default adapter loaded during server rendering. Enabling the payout capability exposed `requestConsume` independently of public output reads. [Download the verified archive](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.14.0)

### Reading a claimed public payment in 0.13.0

A fresh installation read the original 0.001 USDCx Reown purchase after the recipient had claimed it with Privy. Guardian authenticated one read for account nonce 16. The testnet RPC returned the headers and account transactions for the signed block window, 1647891 through 1647915. The SDK matched the payment to block 1647899, checked the separate 0.000126 USDCx fee and returned the merchant's 199-byte P2ID note. Its SHA-256 was `d743c41e892a9fc9e465a4fa50607d344c63b36f535fd2cbd7b484cde6b45b7c`. This read required one EIP-712 authentication signature, zero spend signatures and zero chain submissions. [Payment on testnet](https://testnet.midenscan.com/tx/0x26543e829b82f332fc98df8e8be4d19cbcdf2a31c59faed17bda95399f1a9a47) · [Recipient’s claim](https://testnet.midenscan.com/tx/0x51c865690e1513b067f77e411aa43d3704b1d643f6e8830618fdb4da4b085842)

Chromium independently recovered identical bytes using the recorded Guardian delta and fresh testnet RPC reads. It also reconstructed the same note with the recorded full output reduced to its signed commitments. The merchant’s reload and origin checks used separate purchases on a local Miden MockChain, with 0.12 invoice records stored in IndexedDB. [Read the public output](../sdk/guides/react.md#read-the-public-note-for-a-purchase) · [Run the two-origin checkout](#use-the-miden-react-walletprovider-for-a-public-purchase)

The release passed 116 SDK tests, 45 packaged Chromium checks and three browser checks on testnet. In Chromium and WebKit, changing the requesting origin, payer or invoice prevented note delivery. The merchant downloaded Miden WASM once, on its first successful note decode. Fresh Vite builds covered Reown, Privy and both checkout pages. Next.js 16.4.6 hosts using Turbopack and webpack each recovered the historical 8.999748 USDCx balance on a cold visit and after reload. [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router)

An empty ESM app downloaded the release from private GitHub. Both `npm install` and `npm ci` reproduced all 86 archive files byte for byte, first with the base SDK and then with the optional Miden wallet adapter peer at 0.17.8. The adapter exposed `waitForTransaction` only when the merchant supplied an invoice lookup. [Private prerelease](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.13.0)

### A public purchase with Miden WalletProvider in 0.12.0

A merchant on a second origin used the official Miden React `WalletProvider` and `useWallet` 0.17.8 to request a day pass for 0.001 USDCx. The payer opened an existing account through Reown AppKit and a separate WalletKit test wallet paired over the live WalletConnect relay. The merchant saved the invoice before wallet review. The browser test withheld the host's first `pending` response. After a full reload, the payer shared the account again and selected **Check invoice status**. That single read recovered the original invoice, transaction and block with zero additional spend signatures. [Run the React merchant](#use-the-miden-react-walletprovider-for-a-public-purchase)

| Testnet operation | Account nonce | USDCx before | USDCx after | Fee in USDCx | Receipt |
| --- | --- | ---: | ---: | ---: | --- |
| Reown pays the merchant | 15 → 16 | 9.124110 | 9.122984 | 0.000126 | [Block 1647899](https://testnet.midenscan.com/tx/0x26543e829b82f332fc98df8e8be4d19cbcdf2a31c59faed17bda95399f1a9a47) |
| Privy claims the same public note | 9 → 10 | 0.017866 | 0.018740 | 0.000126 | [Block 1647926](https://testnet.midenscan.com/tx/0x51c865690e1513b067f77e411aa43d3704b1d643f6e8830618fdb4da4b085842) |

The recipient signed in to Privy with an external Ethereum wallet in a separate browser profile. Each account signed one spend and retained its Guardian signer policy. The payer signed six opening messages across the initial session and reload. The recipient signed one SIWE login and three opening messages. An independent RPC read verified the account transactions, public account commitments, Merkle inclusion of the payment note and consumption in the claim block. Chromium did not retain the claim submission's HTTP or gRPC status. The chain and the recipient's authenticated vault confirmed the claim. [Account sessions on two devices](../sdk/guides/wallet.md#use-the-same-account-on-two-devices)

Chromium and WebKit also exercised two identical purchases, a switch of payer during payment and a lost response using a simulated ledger. The two purchases kept distinct IDs and hashes. The checkout downloaded zero WASM bytes through payment, while the wallet downloaded Miden's 21,587,350-byte module on use. Chromium restored the original document with Back and cleared its revoked account. WebKit reloaded the page during navigation and passed the persisted-event regression separately. The SDK passed 103 tests, the packaged checkout passed 44 Chromium checks, and three browser checks on testnet verified cancellation and storage failure. Fresh Vite examples built all four routes. Next.js 16.4.6 hosts built with Turbopack and webpack each recovered the historical 8.999748 USDCx account on a cold visit and after reload. [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router) · [Testnet browser checks](../CONTRIBUTING.md#browser-regression-on-testnet)

An empty ESM app downloaded the release from private GitHub. Both `npm install` and `npm ci` reproduced all 82 files byte for byte and loaded the wallet and checkout exports. Installing the optional Miden wallet adapter peer at 0.17.8 enabled the adapter entry in Node. Its server-rendered state was `Unsupported`. [Download the private prerelease](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.12.0)

### Private merchant payment through Privy and Reown in 0.11.0

A Privy user paid a merchant 0.001 USDCx through the two-origin checkout. Privy React Auth 3.52.1 authenticated the existing payer with SIWE and an external Ethereum test wallet. The payer’s original note file was durable before the EVM spend prompt. After the merchant committed the file to its IndexedDB, the test interrupted the first acknowledgement before it reached the wallet host. On reload, the same order recovered its funding transaction and block. The merchant downloaded the original and acknowledged a second delivery of identical bytes. That recovery made zero new proposals and requested zero spend signatures. [Run the merchant checkout](#pay-a-merchant-privately-and-deliver-its-note)

| Operation | Account nonce | USDCx before | USDCx after | Fee in USDCx | Testnet receipt |
| --- | --- | ---: | ---: | ---: | --- |
| Privy funds the private payment | 8 → 9 | 0.018992 | 0.017866 | 0.000126 | [Block 1647243](https://testnet.midenscan.com/tx/0x625cf51fcc9c079f493f1f3deabb5c5f4f5cae1ce4849a71e5134263ec8840da) |
| The merchant claims the downloaded note through Reown | 14 → 15 | 9.123236 | 9.124110 | 0.000126 | [Block 1647272](https://testnet.midenscan.com/tx/0x4a0f99460945bcff6535f76e0e38ee6539ec916670a0917c9847c41c3dee4784) |

A separate browser profile connected the existing receiving account through Reown AppKit 2.0.0, WalletKit 1.7.0 and the live WalletConnect relay. It claimed the merchant’s downloaded copy. Both operations used the release archive and one EVM spend signature each. The two accounts kept their Guardian signer policies. Authenticated vault balances matched the signed asset changes and public account commitments. Independently, the RPC confirmed both transactions, the note’s Merkle path at funding and its nullifier at collection. Chromium exposed the successful gRPC trailer for the claim. The funding receipt was verified from the chain after the sender’s trailer was unavailable.

The successful sessions used one Privy SIWE signature, six Guardian opening signatures across the payer’s initial session and reload, and three opening signatures at the recipient. An earlier Privy test login stopped when the test runner compared the lookup to the wrong account. That attempt added one SIWE and two opening signatures, with zero financial approvals.

The 0.11.0 archive passed 98 SDK tests, 43 packaged Chromium checkout checks and three browser cancellation or storage checks. Chromium and WebKit recovered a receipt from an authenticated outbox in a fresh wallet profile with an empty journal. Changing the merchant recipient hid the previous order. Those two-browser fault scenarios used a simulated ledger. A separate read of the earlier real payout recovered block 1646184 from the saved pre-signature handle and the already consumed note. It queried the payer’s transactions over 33 blocks. [Recovery API](../sdk/guides/checkout.md#recover-a-private-payment-on-another-device)

Fresh applications built the Privy, Reown and checkout examples with all 80 package files. Next.js 16.4.6 hosts using Turbopack and webpack each recovered the historical 8.999748 USDCx balance on both a cold visit and a reload, with zero chain submissions. The archive is 95,853 bytes with SHA-256 `6ea270abbc91228840899bda0c392817a1da86fa9b16911f36e8fd02677a9d93`. [Install the SDK](../README.md#install-the-testnet-sdk)

A new ESM app downloaded the private GitHub release. Both `npm install` and `npm ci` reproduced all 80 files byte for byte and loaded the public wallet, checkout and outbox exports. [Download the private prerelease](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.11.0)

### Private payout through Reown and Privy in 0.10.0

A Reown AppKit 2.0.0 host paired a software wallet through WalletKit 1.7.0 and the live WalletConnect relay. It recovered a funded account and saved the private P2ID file before the wallet signed. A checkout on a second origin passed the original file and note ID to a Privy React Auth 3.52.1 host. Privy authenticated the recipient’s external test wallet with SIWE. In Chromium, the recipient reviewed which services would see the note, then the creator, receiving account, gross credit and native fee. [Run the payout checkout](#claim-a-private-payout-from-the-checkout)

| Action | Nonce | USDCx before | USDCx after | Fee in USDCx | Testnet receipt |
| --- | --- | ---: | ---: | ---: | --- |
| Reown sends 0.001 USDCx to the recipient | 13 → 14 | 9.124362 | 9.123236 | 0.000126 | [Block 1646184](https://testnet.midenscan.com/tx/0xb2e21f65f41175535075dabb7124fbbf13893963ea1da2daba02377eda01b82b) |
| Privy claims the same private note | 7 → 8 | 0.018118 | 0.018992 | 0.000126 | [Block 1646354](https://testnet.midenscan.com/tx/0xfed7719915219a9dc7308559c9308bffebd84da9169e980e02a0a59520c15846) |

The sender used candidate `79ef15e026919d1bef9419f23a7e121bbc9770e9ec395c21ce867c4be2e3950e`. On that candidate, opening the payout in Privy twice surfaced a browser WASM ownership error after the note lookup and before financial approval. The released archive (`0b69476da3d3000cc0c9022d75068548c8d77182cc281266ff3f9ced9bed701a`) fixed note lookup and import. The recipient reopened the original order and claimed the original note. Each of the two confirmed operations used one EVM spend signature. Across pairing, three Privy logins, reload and independent profiles, the run recorded three SIWE signatures and 21 Guardian opening signatures. Both accounts kept their signer policies. [Browser RPC binding](https://github.com/0xMiden/web-sdk/blob/07b734066f2ee2a7d28cb418aae88315387e67e6/crates/web-client/src/rpc_client/mod.rs#L74-L81) · [Browser note import](https://github.com/0xMiden/web-sdk/blob/07b734066f2ee2a7d28cb418aae88315387e67e6/crates/web-client/src/import.rs#L102-L106)

The RPC verified the original private note’s Merkle path in the send block and its nullifier in the claim block. Authenticated account state matched both balance changes. Chromium did not expose the sender’s gRPC trailer. After reloading Privy, the checkout recovered the same transaction ID and block with zero additional file transmissions or spend signatures. A fresh Reown profile opened the recipient account. Presenting the already consumed note under a different order ID returned `note_unavailable`, and the new order’s status was `unknown`. [Receipt semantics](../sdk/guides/checkout.md#claim-a-private-payout-supplied-by-an-app)

The archive passed 91 SDK tests, 37 checkout and browser import checks, and three browser checks for canceled authorization or failed storage. The import regression uses the real browser WASM bindings, a local test ledger and an empty IndexedDB database. It covers a missing note, a first import and a repeated import. Chromium and WebKit also interoperated with the 0.9.0 private SWAP protocol. Fresh Reown, Privy and checkout installations built with all 72 files from the archive. Two Next.js 16.4.6 hosts, one using Turbopack and one using webpack, recovered the historical 8.999748 USDCx account on a cold visit and after reload, with zero submissions. [Browser regression](../sdk/tests/browser/payout-import.mjs) · [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router)

An empty ESM app downloaded the release from private GitHub, verified its SHA-256, then ran `npm install` and `npm ci`. Each installation reproduced all 72 files byte for byte and loaded the public wallet and checkout exports. [Download the private prerelease](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.10.0)

### Private marketplace through Reown in 0.9.0

A maker offered one base unit of the GOTTY test token for 0.001 USDCx. A checkout on a second origin passed the offer file and its note ID to the taker after negotiating the private SWAP permission. The maker kept the return file. Three isolated Chromium profiles used Reown AppKit 2.0.0 and WalletKit 1.7.0 over the WalletConnect relay. Each operation used one wallet spend signature and paid 0.000126 USDCx. [Run the marketplace](#accept-a-funded-private-swap-from-the-checkout)

| Operation | Account nonce | USDCx balance | GOTTY base units | Confirmed transaction |
| --- | --- | ---: | ---: | --- |
| Maker funds the offer | 5 → 6 | 0.017370 → 0.017244 | 1 → 0 | [Block 1645565](https://testnet.midenscan.com/tx/0x366ca6b67b4e2af0eef681afcdc1c22f516b76f85972a77de5a55c208fb17205) |
| Taker fills through checkout | 12 → 13 | 9.125488 → 9.124362 | 1248 → 1249 | [Block 1645591](https://testnet.midenscan.com/tx/0x60cd67f166d64b1aac4d3ce16de696b393aa24ba88b107529da7bfcdcad3f6e6) |
| Maker claims the return | 6 → 7 | 0.017244 → 0.018118 | 0 → 0 | [Block 1645634](https://testnet.midenscan.com/tx/0xb5df0448fb2db1538e99694371f09db9d55848ddfd80011d80e2233064963a48) |

Reloading the merchant and host recovered the same order, transaction ID and block with zero new spend signatures and zero retransmissions of the note file. On a fresh profile the maker located the return from the original backup and offer ID. Both accounts kept their Guardian signer policies. The RPC confirmed both note inclusions, their consumption heights and all three transactions. Vault amounts came from authenticated wallet state and were checked against the signed changes. The final claim's gRPC response trailer was unavailable in Chromium. Its transaction and nullifier were verified independently through RPC.

The installed testnet archive had SHA-256 `1a64f516aa3ee15dac93b6883d2503d9db8cf5a3a6fc31667d4d2a5ea9584a3a`. The SDK passed 87 native tests, 25 browser checks for the checkout protocol and 3 browser checks for canceled authorization or failed private-file storage. In Chromium and WebKit, an interrupted purchase could be reopened only with the original terms and file. A missing order reservation stopped publication or submission at the next checkpoint. Next.js 16.4.6 hosts using Turbopack and webpack each recovered the same historical 8.999748 USDCx balance on a cold visit and after reload. [SDK integration](../sdk/guides/checkout.md#let-a-dapp-request-a-private-swap-fill)

The authenticated GitHub download matched the file used in testnet. An empty ESM app installed all 70 files byte for byte with both `npm install` and `npm ci`. Reown, Privy and the separate merchant example also passed their production builds against that archive. [Private prerelease](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.9.0)

### Public checkout through Reown in 0.8.0

A merchant on `http://127.0.0.1:18674` requested **0.01 testnet USDCx** from a Reown host on `http://127.0.0.1:18673`. The two existing accounts paired software wallets with AppKit 2.0.0 over the WalletConnect relay using WalletKit 1.7.0 and Chromium 158. The host showed the origin and amount before checking funds, then the recipient, issuer and fee before the EVM spend signature. The installed archive had SHA-256 `7a1e12069b69116e23e304e3c26cdd105b8f0327aa027f8c0f653a9767c71bd7`. [Run the checkout](#request-a-payment-from-a-separate-checkout)

| Account and operation | USDCx before | USDCx after | USDCx fee | Confirmed transaction |
| --- | ---: | ---: | ---: | --- |
| `0x1fada90866c7f5c1202507f3a1a8e0` pays | 9.135614 | 9.125488 | 0.000126 | [Block 1644585](https://testnet.midenscan.com/tx/0xce08916a18d80d64f4fe1434d4b014a0216e186d853861e62f44f13255a37e33) |
| `0xb9a2ea7ab0d467413c70651465a4f9` claims | 0.007496 | 0.017370 | 0.000126 | [Block 1644633](https://testnet.midenscan.com/tx/0xaf37e5252618f709000626a2c3a9590db2e8bcdecaa228410f9b9b7df53bfd0b) |

For order `91a77174-8b54-4a29-a8c3-cfdf09dc8b53`, the test interrupted the first publication after the wallet signed. **Resume signed approval** sent the identical signed proposal to Guardian. The payment required one spend signature. Reloading the host and reconnecting the commerce frame recovered the same order, transaction ID and block with zero additional spend signatures. A separate recipient profile claimed note `0xfb6f7aa1d668987e7279a29fbe5a3e789c0fcd2287cd5f768d3e77cf6189aada` with its own signature. An independent Miden RPC check verified both account transactions, the note's inclusion proof and its nullifier in the claim block. Both accounts kept their signer policies. [Merchant and host API](../sdk/guides/checkout.md#accept-a-payment-request-from-a-miden-dapp)

An earlier test filter stopped a separate order before its proposal reached Guardian. It required an explicit public visibility field that Guardian 0.20.0 can omit. After expiry, the exact proposal and nonce both returned `404`. The payer's nonce and balance stayed unchanged throughout that order's validity window. Its single local spend signature produced zero transfers. [Guardian P2ID visibility](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/types/proposal.ts)

An authenticated download from GitHub returned the same 69,757 bytes installed for the testnet payment. In an empty ESM app, both `npm install` and `npm ci` installed all 64 package files byte for byte and imported the wallet and checkout entry points. Fresh Reown, Privy and merchant builds consumed the same archive. Next.js 16.4.6 hosts using Turbopack and webpack each recovered the historical 8.999748 USDCx account on a cold visit and after reload, with zero submissions. [Download the private prerelease](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.8.0)

### Private payment with local reviews in 0.6.0

Two Chrome sessions recovered existing accounts on Miden testnet using the installed `@gotty/miden@0.6.0` archive. The sender connected its selected EVM wallet through EIP-1193 and saved the private P2ID note file before signing. The recipient imported that file and authorized the claim through its `signTypedData` callback. The payment was **0.001 USDCx** from faucet `0x4cbdcaffe75f0a317482224dae6436`. The archive’s SHA-256 was `e6640427723ec1dbbb79130a832e893c1fdba555471de214c689c1308d31133a`.

| Account and operation | USDCx before | USDCx after | Fee in USDCx | Confirmation |
| --- | ---: | ---: | ---: | --- |
| `0xb9a2ea7ab0d467413c70651465a4f9` sends | 0.009874 | 0.008748 | 0.000126 | [Block 1637748](https://testnet.midenscan.com/tx/0x361f6fa65bb53d6a5e17a7a4f92fe8a4ee69e985529798db3d31714c4941b8a3) |
| `0x9e7fe3f8af2284c129917616534fdf` claims | 0.999874 | 1.000748 | 0.000126 | [Block 1637776](https://testnet.midenscan.com/tx/0x63920d90a9d1b4369c96af223b4e161ec7671b0881658e374e3e8e0b4ceb617f) |

Miden recorded the nullifier of note `0xa561b4d8b924260c484cbaa92bb8a719c3e958625031725240d47ff47376e16d` in the claim block. Both account nonces advanced from 1 to 2 with their existing signer policies. For each transaction Guardian 0.20.0 accepted one proposal POST containing the wallet's EIP-712 signature and returned the matching approval and metadata. One earlier wallet rejection (EIP-1193 code `4001`) produced zero proposal writes. The historical account with 20 expired drafts also passed the cancellation and failed-storage browser checks with zero proposal writes. [Runnable cancellation checks](../CONTRIBUTING.md#browser-regression-on-testnet)

Two fresh browser contexts reopened the accounts and recovered the original transaction IDs and blocks from the saved handles, with zero spend signatures or additional submissions. The live node acknowledged each original submission. The lost-response and single-resend cases were exercised separately on MockChain. [Recovery API](../sdk/guides/recovery.md#recover-an-operation-after-a-reload) · [MockChain scenarios](../sdk/tests/submission-recovery.test.ts)

### Private maker offer through Reown in 0.7.0

The Reown example installed the 0.7.0 archive with SHA-256 `0c58a3703c5fab63da2dd69b57068a1869cbc60c24e8cae7da9fbeaeb8218584`. Two test wallets paired with AppKit 2.0.0 through the live WalletConnect relay using WalletKit 1.7.0. Three independent Chromium 158 contexts covered creation, fill and recovery. The trade exchanged **0.001 USDCx for 1 base unit of GOTTY** issued by `0xe6fd88960759c91135fccf4cd13e3f`. Each operation required one EVM spend signature and a Guardian acknowledgment.

| Operation | USDCx fee | Acting account's USDCx after | GOTTY base units after | Confirmed transaction |
| --- | ---: | ---: | ---: | --- |
| Maker creates the offer | 0.000126 | 0.007622 | 0 | [Block 1643132](https://testnet.midenscan.com/tx/0x9b5e0120447741c113a133d174f0307aa79ac77f6726f4d24fb2a944e7f530b3) |
| Taker fills it | 0.000126 | 9.135614 | 1248 | [Block 1643155](https://testnet.midenscan.com/tx/0x5c9572422f7aa18791f07fca2ecdd6d21b653f7a544707bfa30c107e1c9c81ef) |
| Maker recovers and claims the return | 0.000126 | 0.007496 | 1 | [Block 1643188](https://testnet.midenscan.com/tx/0xef92683abba0c871c589d170a405c37d8efca1130f18d06699d2d9eb3dd4ec79) |

The maker `0xb9a2ea7ab0d467413c70651465a4f9` started with 0.008748 USDCx. The taker `0x1fada90866c7f5c1202507f3a1a8e0` started with 9.134740 USDCx and 1249 GOTTY base units. Independent RPC reads matched both accounts, all three transactions and the consumption of each note. The offer `0x505ad5775e2643c66b61f9caf39b5356b4221f7fb609530a2a0df1dcd1ce571d` was consumed in the fill block. The third browser context connected the maker's original wallet and opened the saved backup. With those files and the original **offer** ID it discovered the private return `0x75e758b7c3e4f6baba26fa0e6d5e97158d3b417d06a7bac064743ac4917875e5`. The claim consumed that note in block 1643188. The account used the same Guardian throughout.

The package also passed strict TypeScript in a standalone app. All 50 installed files matched the tarball in the Reown and Privy examples and in fresh Next.js 16.4.6 hosts. Turbopack and webpack each recovered the historical 8.999748 USDCx account on a cold visit and after reload, with zero submissions. The live swap used software wallets over the relay. The separate Privy login checks and their versions are recorded below. [Run both sides of the swap](#try-a-private-swap) · [Install the SDK](../README.md#install-the-testnet-sdk)

An authenticated download from the private GitHub prerelease returned the same 58,107-byte archive and SHA-256 used in the testnet flow. An empty ESM app ran `npm install` and then `npm ci` from its lockfile. Both installed all 50 files byte for byte and imported the EIP-1193 and typed-data entry points. [Private release asset](https://github.com/0xrouss-miden/gotty/releases/tag/sdk-v0.7.0)

### Private SWAP through Reown

The Reown example installed the 0.5.0 archive with SHA-256 `8fcff4701b2701bc44e7e21a63db5ce509d8ff8a816eadf93b29276fab2c6f94`. AppKit 2.0.0 paired with a WalletKit 1.7.0 test wallet over the live relay in Chrome 158. The maker used Miden JS 0.17.8. The taker first declined the disclosure and Guardian received zero proposals. The accepted offer exchanged **0.001 USDCx for 1 base unit** from faucet `0xe6fd88960759c91135fccf4cd13e3f`. Guardian 0.20.0 co-signed the fill.

| Operation | USDCx fee | USDCx balance after | GOTTY base units after | Confirmation |
| --- | ---: | ---: | ---: | --- |
| Maker creates the private offer | 0.000119 | 0.998762 | 0 | [Block 1633778](https://testnet.midenscan.com/tx/0x12f9d13ad46fd3e2cb93c7a716133af6add1f0acba4742d60640b91d7ca59f7c) |
| Taker fills it through Reown | 0.000126 | 9.134740 | 1249 | [Block 1637298](https://testnet.midenscan.com/tx/0x9d18772886273e8a184ba83c1b4a7c674cc09d9ed5ce823d059eebce369becde) |
| Maker claims the private return | 0.000119 | 0.998643 | 1 | [Block 1637317](https://testnet.midenscan.com/tx/0x86044f0b821a3427cd23220052d8416d8a42cc9d04a997123fc109cf2af7d3db) |

The taker started with 9.133866 USDCx and 1250 base units. Independent RPC reads matched each transaction to its account and block. The offer `0x3be62d8241714894fe61eb062fa6dfb25fae7132b2abee18051dc2a3fe4cced7` was consumed in the fill block. The maker consumed the reviewed return `0x166b565e83de8eedf4e2d2c781f98ae755fb06a8fa8f7f0f56ba77a0a3e88d71` in the claim block. Reloading the original tab and opening an independent profile with only the saved operation handle both recovered the same fill receipt. Opening the second session required the usual Guardian signatures. The two status checks requested zero spend signatures.

Three fill approvals were exercised. The first two proofs expired without inclusion and each candidate was abandoned by its own proposal ID. During the second attempt the RPC reported one of two required validator acknowledgements. After another testnet payment confirmed, the third approval landed on its first submission. The offer and return each have one confirmed consumption. [Candidate recovery](#if-a-submitted-fill-stays-pending) · [Miden validator acknowledgement handling](https://github.com/0xMiden/node/blob/v0.18.4/crates/rpc/src/server/api.rs#L94-L115)

### Privy embedded and external wallets

With `@gotty/miden@0.4.0`, all three host apps built from the installable archive. A Chrome profile used the Privy example at `http://localhost:5173/privy/` to sign in with an external EIP-6963 test wallet. Privy verified the SIWE message for that origin. Selecting **Connect to Miden** requested the Guardian key discovery, lookup and session signatures. The example recovered `mtst1azu76ke4ecs2zqt0wzmyu4926uflh242` and **8.999748 USDCx**, the same address and balance previously recovered through Reown and Dynamic. Signing out returned the user to the Privy sign-in screen.

Two other external wallets then signed in to Privy in separate Chrome profiles. One sent 0.01 USDCx to the other, which claimed the same public note. Each wallet signed one Miden transaction and paid 0.000126 USDCx. The sender's balance went from 9.124244 to 9.114118 USDCx. The recipient's went from 0.874496 to 0.884370 USDCx. The recipient first saw confirmation from Guardian. The RPC block and Guardian's canonical account change independently identified the same claim transaction. [Send, block 1629855](https://testnet.midenscan.com/tx/0x1ef9413e48eb10088be263ef611d46bcfe8b43105c4c1efc56609b881da1ff95) · [Claim, block 1629869](https://testnet.midenscan.com/tx/0x3c01bb5014287db35fcb4c4e1ec59c3bea64510fbca888563c22d100e65090a5)

A separate SIWE test user created one Privy embedded Ethereum wallet using the official `useCreateWallet()` hook in a copy of the host. The example's wallet selector listed the user's external and embedded addresses. Each selection opened its own Miden account. A second browser profile authenticated the same user and recovered both original Miden account IDs. The embedded wallet signed through Privy's confirmation dialog. [Creating a Privy wallet](https://docs.privy.io/wallets/wallets/create/create-a-wallet)

With `@gotty/miden@0.4.1`, both Miden accounts began at zero. The external Ethereum wallet authenticated the test user with SIWE. The wallet selected for each operation signed its own Guardian transaction. The two first claims deployed the accounts, preserving their registered code, threshold and signers.

| Operation | Signing wallet | USDCx balance after | Confirmation |
| --- | --- | ---: | --- |
| Claim 1 USDCx from the faucet | Privy embedded | 0.999874 | [Block 1631362](https://testnet.midenscan.com/tx/0xa17da81f87939cc61451466fa22535e976299f6596f17f4022fc2235b2e7898a) |
| Send 0.01 USDCx to the linked external wallet's Miden account | Privy embedded | 0.989748 | [Block 1631378](https://testnet.midenscan.com/tx/0xba513cdcbb9e9bf5e2735d83499e0ce1e2282849198b2410f37f8c8b8d8e6530) |
| Claim the same note | External | 0.009874 | [Block 1631394](https://testnet.midenscan.com/tx/0xcc2cc8700e4f881900a1ff3df8620d5ca466827ad2e4ab1d14d290be0c607605) |

Each operation cost 0.000126 USDCx. Each review matched the account, amount, note and fee before the selected wallet signed. The example showed the three confirmed receipts and both profiles signed out.

### Reown with the MetaMask browser extension

With `@gotty/miden@0.4.0`, Reown AppKit connected MetaMask 13.59.0 through EIP-6963 in two isolated Chrome for Testing profiles. Each extension recovered an existing Miden account and displayed the Guardian typed-data requests. One sent 0.01 USDCx and went from 0.884370 to 0.874244 USDCx. The other claimed the same note and went from 9.114118 to 9.123992 USDCx. Each account paid 0.000126 USDCx. The RPC confirmed both transaction IDs against their respective accounts and blocks. [Send, block 1631061](https://testnet.midenscan.com/tx/0x483ff0933e2a5aa0e872deac8e919bcd453e485f66e54f3c8e45d1294a835305) · [Claim, block 1631106](https://testnet.midenscan.com/tx/0xd8cd42571cf8e422eb12140e059ae71d00f4b330fe774ecbecbc3465ed93903f) · [MetaMask release](https://github.com/MetaMask/metamask-extension/releases/tag/v13.59.0)

This extension run used a placeholder Reown project ID. Reown's RPC returned HTTP 401 and the extension disconnected during some initial attempts. The confirmed payments used the injected connection after it stayed connected.

### Reown through the WalletConnect relay

With the project's test ID and `@gotty/miden@0.4.1`, AppKit 2.0.0 displayed its pairing QR and connected to a separate Reown WalletKit 1.7.0 client through the live relay. The wallet approved the selected Ethereum account and signed Guardian's three opening requests. The example recovered the account and read 9.123992 USDCx. This run used a WalletKit test client and requested zero transaction signatures. [WalletConnect session methods](https://specs.walletconnect.com/2.0/specs/clients/sign/rpc-methods)

The same AppKit example then paired with Reown's native Swift WalletApp 1.0 (184) on an iPhone 17 simulator running iOS 26.5. The pairing URI from AppKit’s QR opened WalletApp through its deep link. Both accounts approved Guardian Key Discovery, Lookup and Session inside WalletApp and recovered their existing Miden balances. In the first attempt the session prompt did not appear after Lookup. For the two completed recoveries, the test paused the browser after each approval until iOS dismissed the signing sheet. The send and claim used normal timing. [Swift WalletApp source used for the run](https://github.com/reown-com/reown-swift/tree/0789548040b691ee764891099fde959d4bff629a/Example/WalletApp)

| Native wallet action | USDCx before | USDCx after | Confirmation |
| --- | ---: | ---: | --- |
| Send 0.01 USDCx | 0.874244 | 0.864118 | [Block 1632710](https://testnet.midenscan.com/tx/0x9840aea898526f94e4028bd5498529d9b3c8be1cc52279f7ca2f41217327a38a) |
| Claim the same note | 9.123992 | 9.133866 | [Block 1632779](https://testnet.midenscan.com/tx/0x0890f87029e66db28808eea28ec7e8ee0fe3fbd28b98e89bf762b1bab75e1858) |

The recipient selected note `0xe5ac489622700ecf468fb6a0a49962c5118cba2aa5f444f405f7d439ad25c57f` from two available notes. Each account paid 0.000126 USDCx. An independent RPC read matched each transaction to its account and block. Optical QR scanning on a physical phone remains untested.

The official MetaMask Mobile 8.24.0 simulator build (4823) requested wallet restoration on the first deep-link attempt. In a separate fresh simulator it created a wallet and reached the home screen. AppKit reached the real relay, then the simulator ran out of disk headroom before pairing. The [dev.3 run](#development-build-0240-dev3) later verified a claim on a physical phone.

### Installation and browser checks

An empty EVM app downloaded `gotty-miden-0.6.0.tgz` from the private GitHub release. The downloaded SHA-256 matched the archive used for the testnet payment. Both `npm install ./vendor/gotty-miden-0.6.0.tgz` and a subsequent `npm ci` succeeded. The installed package contained all 44 original files byte-for-byte, and the app imported the EIP-1193 and typed-data entry points. [Install the current SDK](../README.md#install-the-testnet-sdk)

The 0.6.0 archive installed byte-for-byte (44 files) in the Reown and Privy Vite examples and two fresh Next.js 16.4.6 hosts. Both Vite entry points and the Dynamic demo built, and the ethers signer test passed. Chrome 158 recovered the same testnet account with 8.999748 USDCx after a cold visit and a reload under each Next.js compiler (Turbopack and webpack). These four reads submitted zero transactions. [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router) · [Verified payment](#private-payment-with-local-reviews-in-060)

Two clean Next.js 16.4.6 installations reproduced all 42 files from the 0.5.0 archive. Both Turbopack and webpack prerendered the host's wallet action. Chrome 158 requested zero Miden services, WASM files or signatures before activation. Activating the wallet after a cold load and after a reload recovered **8.999748 USDCx** with three Guardian signatures each time. The four recoveries submitted zero transactions. The same archive passed the ethers signer test and production builds of both Vite hosts. [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router)

Two Next.js App Router applications installed the 0.4.1 archive with Node 22.23.3, Next.js 16.4.6 and React 19.2.7. Each installation reproduced all 40 files from the archive. Turbopack and webpack both prerendered the wallet action with their default configuration. In Chrome 158, a cold visit and a reload reached the button with zero Miden service requests, WASM requests or wallet signatures. Clicking it loaded the WASM and recovered the selected account and its 8.999748 USDCx on each run. Webpack emitted a top-level `await` compatibility warning for older targets. [Next.js integration](../sdk/guides/wallet.md#nextjs-app-router) · [Client-side library loading](https://nextjs.org/docs/app/guides/lazy-loading#loading-external-libraries)

On December 2, 2026, Reown AppKit 2.0.0 and Privy React Auth 3.52.1 passed TypeScript checking and production builds with `@gotty/miden@0.3.0` and viem 2.58.8. Both public IDs were set so Vite included both hosts. Node 22.23.3 with npm 10.9.9 and Node 26.12.0 with npm 11.20.0 each installed the checked-in lockfile in a fresh directory. The npm 11 build installed the release archive directly. In both builds the installed SDK files matched the archive.

A separate Vite app installed the same archive and configured only the Privy host. TypeScript accepted the selected Privy wallet's provider directly and through the viem signing callback. Chromium loaded the Privy host and requested its app configuration. No Miden service or WASM was requested. This startup check used a placeholder app ID and intercepted external requests. [Privy host](privy/host.tsx)

In a fresh Chrome profile, the Reown production build found an injected EIP-6963 test wallet through its connection dialog. Miden loaded when the user clicked **Connect to Miden**. Guardian recovered `mtst1azu76ke4ecs2zqt0wzmyu4926uflh242` with **8.999748 USDCx**. The wallet signed key discovery, account lookup and the session grant. Disconnecting from Reown released the local Miden database. The Dynamic sandbox demo recovered the same account and balance using the same external signer. An earlier check of SDK 0.2.1 also declined the first Guardian signature through Reown and retried with the Ethereum wallet still connected. [Testnet account evidence](../demo/README.md#sdk-021-with-two-active-sessions)

A separate Chromium check held Privy's selected wallet fixed in React and used a fixture provider and Miden session. Account changes and disconnects cleared an open payment review, balance and account choice. A Guardian revocation preserved the balance for the same wallet. A later account change also cleared that retained balance, including during reconnection.

The Dynamic demo records its own testnet transactions and the settings used for those runs. [Dynamic testnet evidence](../demo/README.md#testnet-evidence)
