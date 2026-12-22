## Private testnet candidate

The local verifier compared two builds, checked the API, ran the SDK and host suites, installed the package in separate consumers and synced testnet up to account lookup. Check the package with `shasum -a 256 -c SHA256SUMS` from this directory.

Record each remaining result on the exact archive above. Include the date, device or browser, wallet version, proof mode, prompts, time to confirmation and any intervention. Keep account identifiers, note files, wallet keys and MFA codes out of shared evidence.

- [ ] Reopen a previously created testnet account and compare its identity, public notes and balance.
- [ ] Send public test USDCx. Verify the transaction ID, block, recipient, asset and amount.
- [ ] Claim the exact note. Recover the sender and recipient on separate fresh devices and reconcile both balances with fees.
- [ ] Decline approval and reject a reservation. Interrupt submission and recover the same order without a second spending signature or broadcast.
- [ ] Test MetaMask Mobile through WalletConnect on a physical device. Cover refusal, approval, reconnection and a confirmed payment. On an iPhone, check that the Miden session stays open after each switch to the wallet and back.
- [ ] Test an embedded Dynamic wallet with mandatory signing MFA. Cover canceled and delayed challenges, retry, reconnection and a confirmed payment.
- [ ] Send to an independent Miden wallet, claim there and verify the result on both sides. Record any unsupported request.
- [ ] Review unresolved findings and record the private beta decision. Keep developer trials and public distribution as separate decisions.
