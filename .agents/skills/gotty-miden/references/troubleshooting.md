# Diagnose a Gotty integration

Start with the failing stage and a sanitized error code. Keep the original order and private files. Avoid reproducing failures with a live payment.

## Install or browser build

- **Missing SDK or `/operations`.** From the app directory check the lockfile and `npm ls @gotty/miden @miden-sdk/miden-sdk`. Use the approved private archive. The 0.23.0 build lacks the recovery helpers and cannot sync. Follow the [upgrade and backup instructions](../SKILL.md#find-the-installed-sdk) before connecting. For a fresh Gotty clone, run `npm ci` and `npm run build --workspace ./sdk` before checking workspace entries.
- **Missing or incompatible peer.** Use the installed SDK's `peerDependencies`. Only install the Dynamic or wallet-adapter peers for those integrations. Check `guides/react.md` for the merchant's additional React dependencies. The [checker](../scripts/check.mjs) follows npm's `node_modules` layout. With the documented [Vite `resolve.dedupe` setting](https://vite.dev/config/shared-options.html#resolve-dedupe), run it from the Vite root with `--vite` to check both the SDK and app copies of Miden. Align both with the SDK pin. For other resolution schemes inspect the app's resolved dependencies directly.
- **Vite worker or WASM failure.** Merge the settings in `guides/wallet.md` into the app's existing Vite config. Check that the worker and WASM assets load from the deployed base path. A local-only proof needs a worker. Respect that choice on failure.
- **TS2430 in Vite's `Plugin.load` declaration.** With Vite 6.4.4, Rollup 4.71.0 and `exactOptionalPropertyTypes`, importing `defineConfig` can pull conflicting declarations into the app typecheck. For a simple config, remove that import and export the same settings with `export default { … }`. Keep strict checking. If the project needs Vite types, check compatible Vite and Rollup versions.
- **Next.js server rendering.** Put the wallet action in a Client Component. Load Gotty inside the click handler. Check first load, reload and the production build.

## Wallet or session

| Signal | How to respond |
| --- | --- |
| `wallet_request_rejected` | Respect the refusal. Let the user initiate another attempt. Check any saved operation first. |
| `wallet_method_unsupported` | Check the selected provider's `eth_accounts` and `eth_signTypedData_v4` support or adapt its typed-data callback. |
| Multiple Dynamic prompts | Distinguish login, account discovery, session authorization and spending. Use `onStepUp` for embedded signing verification. If the last authenticator code was just accepted, let the user wait for a fresh code in the app. |
| `AccountSelectionRequiredError` | Offer the returned choices. Pass the saved account ID on recovery. A missing saved account needs investigation before creating anything. |
| `guardian_session_ended` or a changed wallet | Clear the old UI, close that session and reconnect explicitly with the intended selection. Restore status from the saved record. |

## Interrupted payment

- `account_busy` means another operation has reserved the account. Keep storage callbacks limited to storage. Refresh after the foreground operation settles. For `account_state_changed`, refresh and show an updated review before any new approval.
- `approval_publication_unknown` means the wallet signed. With the original review still open, the user can choose to resume via `session.resumeSignedApproval(error.proposalId)`. After closing that session, check the original handle. Read `guides/payments.md` before adding a retry action.
- A status check, a proof retry and resubmitting a retained proof have different effects. See `guides/recovery.md` before offering any action. After a timeout or missing acknowledgement, check the saved order first. Preserve a richer handle with `mergeOperationHandle`. A new browser needs the app's stored record for that order.
- A recipient cannot see a private payment until the sender delivers its note. After the payment confirms, builds newer than 0.24.0-dev.9 deliver it with `session.deliverPrivateNote({ nonce, noteId })`. Ask the user first, because Note Transport stores the note without encryption. Builds newer than 0.24.0-dev.8 return a file instead with `getPrivateNoteFile` and the same values. Both values are in `getHistory()`. Builds newer than 0.24.0-dev.10 show whether the recipient has claimed it with `isPrivateNoteClaimed`. A missing swap file needs the original backup.
