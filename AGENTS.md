# Working on Gotty

Gotty adds Miden Testnet to an app's existing EVM wallet. The app owns login, wallet selection, consent and durable orders. The browser SDK manages a session with Guardian. Keep the integration usable without a second wallet or a specific login provider.

## Choose a starting point

| Task | Read first |
| --- | --- |
| Integrate Gotty into an app or diagnose an install | [gotty-miden skill](./.agents/skills/gotty-miden/SKILL.md) and [SDK quickstart](./sdk/README.md). For another repo, [copy the skill](./README.md#use-the-skill-in-another-app) into the app. |
| Change account, signing or transaction behavior | [Architecture and ownership](./ARCHITECTURE.md), then the relevant feature in [sdk/src](./sdk/src) and its [tests](./sdk/tests). |
| Change a wallet UI or connector | [Dynamic demo](./demo/README.md), [Reown](./examples/reown/host.tsx), [Privy](./examples/privy/host.tsx) or [shared host code](./examples/shared). Keep provider UI out of the SDK core. |
| Check evidence or prepare a release | [Plan](./sdk/PLAN.md), [candidate results](./examples/README.md#current-private-candidate) and [release procedure](./README.md#prepare-a-private-candidate). The [private developer trial](./trials/first-payment/README.md) has its own materials and scoring. |

## Verify the relevant path

Use Node 22.13+ on the 22.x line or Node 24+. Run `npm ci` at the repository root. Commands below start there.

| Change | Checks |
| --- | --- |
| SDK implementation or public types | `npm test` builds and runs the SDK suite. Use `npm run check:api` for the public contract and `npm run test:orders` for durable recovery. |
| Package, starter or skill | `npm run test:skill` tests portability. `npm run test:package` checks installed TypeScript and browser consumers. The demo resolves source directly. |
| Demo or examples | `npm run test:demo` checks cold startup. For examples, run `npm run build --workspace ./sdk`, then `npm ci --prefix examples`, then `npm run test:examples`. Refresh this separate install after SDK changes. |
| Full verification | `npm run verify` includes lint, builds, tests, two packs and installed apps in Chrome. See the [command list](./README.md#develop-and-package) for focused checks. The optional `--testnet` flag adds live reads up to account lookup. |

## Preserve the contracts

- Use the [package exports](./sdk/package.json) from host code. Keep the browser runtime lazy. Change source files and rebuild generated output. The SDK README and guides ship in the archive, so editing them changes the candidate bytes.
- Scope sessions to the selected wallet. Abort on switch or logout. A review, retained signature and proof belong to their original session. Persist portable handles before signing and before broadcast. A lost reply calls for [checking the original operation](./sdk/guides/recovery.md).
- Test with local fixtures first. Get specific approval before starting live wallet actions. Leave signing and verification to the user. Keep local environment files, private records, note files, codes and candidate artifacts out of commits and shared logs.
- Distinguish local checks, read-only sync, funded runs and independent trials in reports. Record skipped checks as skipped. Keep distribution and publishing separate from verification.
