# Gotty for coding agents

Use the [Gotty skill](./.agents/skills/gotty-miden/SKILL.md) to integrate `@gotty/miden` with an app’s existing EVM wallet. It covers Miden Testnet accounts, payments and recovery. For changes to this repository, [start here](#work-on-gotty).

## Use the skill in another app

[Install the SDK](./README.md#install-the-testnet-sdk) in the app. Copy the entire [`gotty-miden` folder](./.agents/skills/gotty-miden), including its checker and references.

| Agent | Project folder | How to invoke |
| --- | --- | --- |
| [Codex](https://learn.chatgpt.com/docs/build-skills) | `.agents/skills/` | `$gotty-miden` |
| [GitHub Copilot](https://docs.github.com/en/copilot/concepts/customizations/agent-skills) | `.agents/skills/` | Ask for the Gotty skill |
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/` | `/gotty-miden` |

From the Gotty checkout, set `app` to the target project. For Claude Code, change `skills` to `.claude/skills`. This stops if a copy already exists.

```sh
app=/absolute/path/to/your-app
skills=.agents/skills
skill=$skills/gotty-miden
test -f "$app/package.json" &&
  mkdir -p "$app/$skills" &&
  mkdir "$app/$skill" &&
  cp -R .agents/skills/gotty-miden/. \
    "$app/$skill/" &&
  (cd "$app" &&
    node "$skill/scripts/check.mjs")
```

The checker prints the installed SDK version and guide directory. It runs offline without loading the app or opening a wallet. For other agents, point directly to the copied `SKILL.md`.

Try asking for a recovery check in an app that already sends payments.

> Use the Gotty skill to trace a reload after a payment times out. Check the original transaction and block. Add a test that fails if the app requests a second spending signature.

## Work on Gotty

- **SDK** — Read the [architecture](./ARCHITECTURE.md) and edit [source](./sdk/src) alongside its [tests](./sdk/tests). Import through [public exports](./sdk/package.json) in host code. Keep browser code lazy. Changes to the SDK README or guides change the package bytes.
- **Wallet integrations** — Keep login, wallet selection and consent in the host. See [Dynamic](./demo/README.md), [Reown](./examples/reown/host.tsx), [Privy](./examples/privy/host.tsx) and [shared UI](./examples/shared).
- **Dynamic MFA tests** — Follow the [sandbox procedure](./CONTRIBUTING.md#test-dynamic-signing-mfa). The default command is read-only. Use the live fixture only with explicit authorization for that run.
- **Recovery** — Scope each session to one selected wallet. Abort on switch or logout. Save the operation before signing and again before broadcast. After a lost reply, [check the original operation](./sdk/guides/recovery.md).
- **Verification** — Start with local fixtures and the [focused checks](./CONTRIBUTING.md#focused-checks). Use `npm run test:skill` for docs and skills. Run `npm run verify` for full verification. `npm run check:payments`, `check:metamask` and `check:iphone` create and discard their own wallets, so they [may run without asking](./CONTRIBUTING.md#check-wallets-without-a-person). Keep every other live wallet action under user control and private records out of Git and logs.
- **Releases** — Follow the [candidate procedure](./CONTRIBUTING.md#prepare-a-private-candidate). Report simulated checks, read-only sync, funded runs and [independent trials](./trials/first-payment/README.md) separately. Record skipped checks.
