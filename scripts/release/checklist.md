## Private testnet candidate

The local verifier compared two builds, checked the API, ran the SDK and host suites, installed the package in separate consumers and synced testnet up to account lookup. Check the package with `shasum -a 256 -c SHA256SUMS` from this directory.

Record each remaining result on the exact archive above. Include the date, device or browser, wallet version, proof mode, prompts, time to confirmation and any intervention. Keep account identifiers, note files, wallet keys and MFA codes out of shared evidence.

Run these from the repository with `GOTTY_SDK_TARBALL` set to that archive. They need no person.

- [ ] `npm run check:payments` checks a refusal, recovers the original 0.01 test USDCx payment after a lost reply and again in a clean payer profile, claims on a fresh profile and pays a wallet without Gotty.
- [ ] `npm run check:metamask` signs every message with the code that MetaMask publishes.
- [ ] `npm run check:iphone` keeps a session open while its page is frozen behind another app.

These need a person, a phone or a saved account. A private candidate does not wait for them. Record each one as done or skipped.

- [ ] Reopen a previously created testnet account and compare its identity, public notes and balance.
- [ ] Test MetaMask Mobile through WalletConnect on a physical device. Cover refusal, approval, reconnection and a confirmed payment. On an iPhone, check that the Miden session stays open after each switch to the wallet and back.
- [ ] Test an embedded Dynamic wallet with mandatory signing MFA. Cover canceled and delayed challenges, retry, reconnection and a confirmed payment.

Record the remaining beta evidence separately. A clean browser profile on the same machine counts only as a rehearsal.

- [ ] On two physical devices, compare the same account, order, proposal, transaction, block and balance after fees. Recovery must request zero spending signatures and make zero submissions.
- [ ] Verify the participant ZIP checksum, record it for both teams and keep the observer scorecard private.
- [ ] Two independent teams each integrate from scratch and confirm 0.01 test USDCx before 30:00 without help. Each recovers its own order on another physical device, with exactly one payment and fee in the final history.
- [ ] Complete an order in an independently maintained Miden dapp. Record its version, the requested action, receipt match and read-only recovery after reload.
- [ ] Review unresolved findings and record the private beta decision. Keep public distribution separate.
