# Make one payment from your app

**Start the timer when you open this page.** Use your existing browser app and the wallet input assigned to you. The goal is to display your Miden Testnet address and get a receipt for one public payment of **0.01 test USDCx** to the separate recipient you control. Allow 30 minutes, including installation, prompts and network time.

## Install the private build

Use a test branch with Node 22.13+ on the 22.x line or Node 24+, npm and your app's dependencies installed. Keep this folder private. You have everything you need from Gotty here.

1. Check the archive against `SHA256SUMS` in this folder. On macOS or Linux, run `shasum -a 256 -c SHA256SUMS`. Stop on a mismatch.
2. Copy the supplied `.tgz` into `vendor/` in your app. Use the following commands from your app root. Choose a fresh destination if you already have a `first-payment.ts`.

```sh
npm install ./vendor/gotty-miden-0.24.0-dev.3.tgz
mkdir -p src
cp -n node_modules/@gotty/miden/guides/first-payment.ts src/first-payment.ts
```

3. Follow the [Vite](../../sdk/guides/wallet.md#configure-vite) or [Next.js](../../sdk/guides/wallet.md#nextjs-app-router) setup as appropriate. Start the [quickstart at Connect an existing wallet](../../sdk/README.md#connect-an-existing-wallet). Skip the repository build instructions. Choose **one** input, either your selected EIP-1193 provider or your existing typed-data signing callback.

## Record the first receipt

- Show the recovered address and spendable balance. Note the elapsed time. Stop if the account is unexpected or lacks the amount plus the displayed fee.
- Review the public recipient, issuer, amount, fee and proof mode. The example uses the remote prover by default. [What gets shared](../../sdk/guides/wallet.md#generate-the-transaction-proof-on-the-users-device)
- Save the order and approve once. Keep the **updated operation handle** with its transaction ID and expiry for the second device. The [example](../../sdk/guides/first-payment.ts) stores it only in the current tab. Keep that tab open until you have saved the record privately.
- Record the elapsed time at the first `included` result matching your proposal, transaction ID and block. Verify the public note's recipient, issuer and amount. Refresh the sender and check the balance fell by exactly the payment plus its fee. Keep identifiers in your own app.

If the reply is lost or the timer reaches 30 minutes, record where you stopped. A timeout leaves the result unknown. Check the [original operation](../../sdk/guides/recovery.md#check-for-an-exact-transaction-and-block) before doing anything else. Do not start a second payment.

## Recover on another device

Time this separately. Use a clean browser on another physical device. Open your app, reconnect the same wallet and use the original account ID. Retrieve the saved handle through your own private order store or a private transfer of the record. A new tab cannot read the original tab's `sessionStorage`.

Use the [read-only receipt check](../../sdk/guides/recovery.md#check-for-an-exact-transaction-and-block) on the same order. Compare address, proposal, transaction ID, block and balance after amount and fee. Connection prompts are expected. Stop if asked to approve another spend. Close your sessions when finished.

Tell the observer what took the longest, where you first got stuck and what you would change. Keep wallet keys, codes, receipts, handles and account details private.
