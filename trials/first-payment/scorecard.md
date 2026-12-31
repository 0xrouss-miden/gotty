# First payment observations

Keep this sheet private. Use one column per independent developer and a fresh copy for any rerun. Leave unknowns visible. Record elapsed times as minutes and seconds. Use yes, no or unknown for checks. The team keeps identifiers, order records, addresses and receipts. Never capture keys, verification codes, wallet screens or note files.

| Setup | A · Provider | B · Typed data |
| --- | --- | --- |
| Date, run number, first attempt or diagnostic rerun | | |
| SDK version, SDK SHA-256 and ZIP SHA-256 | | |
| App framework, bundler, Node and npm | | |
| Browser, OS and wallet versions | | |
| Existing login, funded sender ID, distinct recipient, spendable balance, private order store and second device ready? | | |
| Selected wallet opens that funded ID on the starter's default Testnet Guardian? | | |
| Team privately supplied the funded ID, expected sender address and recipient address? | | |
| Independent developer, fresh integration and no preview of funding setup? | | |
| Adapter actually used and whether it matched the assignment | | |

| First attempt | A | B |
| --- | --- | --- |
| Elapsed to address | | |
| Elapsed to first matching receipt | | |
| Count and elapsed time for each prompt type (discovery, lookup, session, spending and verification) | | |
| Declines, retries and delays | | |
| Proof mode, proving duration and submission duration if measured | | |
| First confusing step and time | | |
| Help requested, intervention, delays or failure reason | | |
| Sender matches the funded ID and expected address? | | |
| Review checkpoint persisted outside the tab before signing? | | |
| Transaction checkpoint with ID and expiry persisted outside the tab before broadcast? | | |
| Included proposal, transaction and block match? | | |
| Public output on that exact transaction and block matches recipient, issuer and 0.01 amount? | | |
| Sender balance fell by 0.01 plus actual send fee? | | |
| Address and matching receipt before 30:00, unassisted? | | |

| Separate recovery | A | B |
| --- | --- | --- |
| Other physical device, clean browser and time to recover | | |
| Same wallet and Miden address? | | |
| Same order, proposal, transaction and block? | | |
| Zero spending signatures and broadcasts during recovery? | | |
| Same settled balance and no additional spend? | | |
| Final history and balance show exactly one payment and fee across both devices? | | |
| All saved trial operations checked read-only and none left unresolved? | | |
| What would the developer change first? | | |
| First attempt outcome and reason (blocked before opening, pass or miss) | Not run | Not run |

**Joint decision** — Pending both first attempts. Verify that both teams used the same SDK and ZIP digests. Apply the [pass criteria](./README.md#score-the-first-attempts) to each team separately. Include outage time. Report diagnostic reruns separately and exclude them from this decision.

**Next change and owner** — Pending observations.
