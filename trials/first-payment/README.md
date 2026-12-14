# First payment trial

Can two independent teams each add Miden to an existing EVM app, show an address and obtain a matching receipt in **30 minutes**, then recover the same order on a second device? Run both sessions on one private build. A clean install or an internal rehearsal cannot count as either team.

## Before inviting anyone

1. Finish the [wallet checks](../../sdk/PLAN.md#first-release-decision) and decide whether to share this build privately. Keep the participant ZIP separate from the internal evidence. Preparing it sends nothing.
2. Recruit two developers from different teams who have not worked on Gotty. Team A uses its selected EIP-1193 provider. Team B uses its existing typed-data signing callback. Each team needs its own app, a test wallet it controls, a separate receiving account and a second physical device. Never distribute a signing key.
3. Have each team verify its own setup without seeing the exercise. Its app builds, login works, and its selected EVM account controls an idle Miden Testnet account with **spendable** USDCx for 0.01 plus fees. A note awaiting a claim is insufficient. Verify wallet access from both devices. Keep the timed integration fresh.
4. From the repository root run `sh trials/first-payment/prepare.sh`. It uses the [retained candidate](../../README.md#prepare-a-private-candidate), checks the dev.3 digest and packages the original archive, its guides and the [participant brief](./START.md). The local tools are `shasum`, `tar` and `zip`. Keep the ZIP digest and use **the same ZIP** for both teams. A version change calls for a new trial.

### Invitation draft

> Would you try adding Miden Testnet to a browser app that already has EVM login? We’d like to watch you make one small test payment and check it from another device. Allow about an hour, including setup and feedback. Use a test wallet and a recipient your team controls. You’ll keep your keys and wallet screens private. We’ll record elapsed times, whether the receipt matched and where you got stuck. Please leave the exercise unopened until we start.

## Run each session

Use a private copy of the [scorecard](./scorecard.md). Run the sessions separately. Give each developer their assigned input and the ZIP at the start. Do not coach the second team using the first team's experience.

| When | Observer action |
| --- | --- |
| Developer opens `START.md` | Start one clock. Include install, prompts, proving and network waits. Record time to address and first matching receipt from this same start. |
| Developer requests help | Record the first point of confusion and the intervention. You may stop unsafe activity at any time. If you provide an integration hint, code or a fix, mark the attempt assisted. |
| Payment appears | Have the team privately compare the saved order and receipt. Verify the exact proposal, transaction and block, the public note's intended recipient, USDCx issuer and amount, and the sender balance after fees. Record matches only. |
| 30 minutes elapse | Freeze the timed result. A late receipt can support recovery but cannot pass the time limit. If the outcome is unclear, reconcile the same order. Never ask for another spend to complete the exercise. |
| After inclusion | Time recovery separately. The developer opens a clean browser on a second physical device and retrieves the original order through private storage. Check the same address, receipt and balance without a second spend. A new session can require connection signatures. |

**Pass** requires both teams independently meeting every condition, including recovery. Missing the 30-minute target, missing evidence, wrong output, a duplicate payment or integration help prevents a pass. A temporary SDK timeout can still resolve on the original order within the time limit. If a prerequisite fails, mark the session blocked and document why. Preserve first attempts and report any reruns separately. A fast result on one input cannot compensate for the other.

After both sessions compare first blockers, manual interventions and time spent on wallet prompts versus proving. Prioritize the smallest change that addresses the observed problem. Make a separate [distribution decision](../../sdk/PLAN.md#distribution-and-mainnet).
