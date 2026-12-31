# First payment trial

Can two independent teams each add Miden to an existing EVM app, show an address and confirm one public payment of **0.01 test USDCx in under 30 minutes**, then recover the same order on a second physical device? Run both sessions on one private build. A clean install or an internal rehearsal cannot count as either team.

**Use the participant ZIP from the [current candidate](../../CONTRIBUTING.md#prepare-a-private-candidate).** The archived dev.3 ZIP cannot open accounts on Guardian 0.22. The candidate workflow generates the new ZIP locally. Repeat the [wallet checks](../../sdk/PLAN.md#when-to-repeat-internal-checks) on its exact SDK archive before sharing. Each team tests recovery of its own order in its own app.

## Prepare both sessions

1. Recruit two developers from different teams who have not worked on Gotty. Team A uses its selected EIP-1193 provider. Team B uses its existing typed-data signing callback. Each team needs its own app, a test wallet it controls, a separate receiving account and a second physical device. Never distribute a signing key.
2. Confirm who may receive the private build and schedule separate one-hour sessions. Share only the participant ZIP when the session starts. Keep the scorecard, internal wallet kits and evidence private.
3. A teammate who controls the test wallet handles setup and all wallet prompts. Keep setup private from the timed developer.
   - Use a funded account or follow [steps 1–3 of the demo](../../demo/README.md#acceptance-walkthrough) with the same EVM account the app will use. Claim the faucet note. Confirm **spendable** USDCx for 0.01 plus fees. Use a second account for the receiving address (steps 1–2 only). Keep both idle.
   - Retain the funded sender's hex Miden account ID and the two Miden addresses privately. The demo's **Saved operations on this device → Download operation handle** for the confirmed faucet claim contains `accountId`. Only the team needs those values. Keep the claim record out of the new order.
   - For either funding path, have the owner confirm that the selected EVM wallet opens that exact funded ID on the [default Miden Testnet Guardian](../../sdk/src/miden/network.ts) at `https://guardian-testnet.openzeppelin.com`. The starter uses those defaults. If the account belongs to another Guardian or access is unverified, mark setup blocked before sharing the exercise.
   - Check that the app builds and its login reaches the same EVM account on both devices. Confirm the team can recover a private order record on the second device through its store or a private transfer. Reserve SDK integration and recovery for the session. If the signer cannot use the demo and no funded account is available, mark setup blocked.
4. From the repository root run `npm run beta:trial` (or `sh trials/first-payment/prepare.sh`). This checks the verified SDK, its embedded version and dependencies, the [participant brief](./START.md) and the reproducibility of `artifacts/trials/<version>/gotty-trial.zip`. Run `shasum -a 256 -c SHA256SUMS` in that directory. Record both SDK and ZIP digests. Give **the same ZIP** to both teams. A version change calls for a new trial.

### Invitation draft

> Would you try adding Miden Testnet to a browser app that already has EVM login? We’d like to watch you make one small test payment and check it from another device. Allow about an hour for the session and feedback. Please bring two physical devices and a teammate who can prepare and operate a test wallet in advance. Use a recipient your team controls. You’ll keep your keys and wallet screens private. We’ll record elapsed times, whether the receipt matched and where you got stuck. Please leave the exercise unopened until we start.

## Run each session

Use a private copy of the [scorecard](./scorecard.md). Run the sessions separately. At the start, the wallet owner privately gives the developer the funded sender's hex Miden account ID, expected sender address and recipient address. Keep the setup steps and faucet record private. Give the developer their assignment and ZIP. Open `START.md` first. Record yes, no or unknown for each check. Keep identifiers with the team. Do not coach the second team using the first team's experience.

| When | Observer action |
| --- | --- |
| Developer opens `START.md` | Start one clock. Include install, prompts, proving and network waits. Record time to address and first matching receipt from this same start. Confirm the adapter actually used matches the assignment. |
| Developer requests help | Record the first point of confusion and the intervention. You may stop unsafe activity at any time. If you provide an integration hint, code or a fix, mark the attempt assisted. |
| Before approval | Confirm the selected account, opening balance, no pending operation and private storage beyond the tab. Have the team check that the app waits for each save to finish. |
| During approval | For either storage path, confirm the review save completed before signing and the transaction save before broadcast. Have the team compare save completion with the signing and submission steps privately. A final record alone cannot prove the ordering. |
| Payment appears | Have the team privately compare the saved order and receipt. Verify the exact proposal, transaction and block. The public output for that same transaction and block must match the intended recipient, USDCx issuer and amount. Check the sender balance after fees. |
| 30 minutes elapse | Freeze the timed result immediately. A late receipt can support recovery but cannot pass the time limit. Let any in-flight authorization settle before checking that session. Reconcile only the original order. Never ask for another spend. |
| After inclusion | Time recovery separately. The developer opens a clean browser on a second physical device and retrieves the original order through private storage. Check the same address, receipt and balance without a second spend. A new session can require connection signatures. |
| End of session | Compare the sender's history and final balance with the opening state. Require exactly one payment and fee across both devices. Separately, check each saved trial operation read-only. A pending, unknown or unaccounted attempt leaves the result unresolved. |

### Score the first attempts

- **Blocked** applies only before the developer sees the exercise. Record the missing prerequisite and reschedule once ready. No attempt has started.
- **Pass** requires the assigned adapter, an unassisted address and matching receipt before 30:00, both saves in the required order, correct output, successful recovery, exactly one payment and fee and no unresolved attempt. Every required check must be yes. A timeout can resolve on the original order within the time limit.
- **Miss** applies if a started attempt falls short, including missing evidence. Outages count toward elapsed time. Record the cause separately and keep the original result.

Both independent first attempts must pass on the same ZIP. Reruns are for diagnosis only. A rerun cannot replace a miss. Use fresh teams for a new trial.

After both sessions compare first blockers, manual interventions and time spent on wallet prompts versus proving. Prioritize the smallest change that addresses the observed problem. Make a separate [distribution decision](../../sdk/PLAN.md#distribution-and-mainnet).
