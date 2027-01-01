# Checking the public SDK contract

Run `npm run check:api` from the repository root after `npm ci`. The comparison uses the local TypeScript compiler and the nine package entry points. It works without Git history, a downloaded archive or a network connection. Both `npm run verify` and `npm run verify:package` check public types and runtime names. Full verification checks the types as soon as the first build finishes. The [runtime test](../../sdk/tests/public-api.test.ts) loads all nine entries.

The compiler enables exact optional property types. The structural check detects `any` on top-level fields and on immediate callback arguments and return types. A separate syntax check rejects explicit `any` at any depth in the SDK’s reachable emitted declarations. It skips external dependencies, comments and string literals. The installed consumer also checks the contextual type of the progress callback.

The [multi-network reference](./networks.d.ts) comes from the reviewed local declarations after dev.12. This tree still has the dev.12 package version. The retained dev.12 release archive predates the new network-aware contract. Keep [the original dev.1 declarations](./dev.1.d.ts) as historical test data. These files never ship in the SDK. Internal paths are in a separate namespace so both versions resolve the same external dependencies.

The check compares export names and kinds, signatures and overloads, and public class members. It also compiles an application against both versions, checking mutual assignability and writable keys for exported types. The checker also compares constructor arguments, all public static overloads and the asset-only adapter. Generic proof options and wallet instances run at their defaults and with local, remote and mixed modes. It checks the printed signature of every overload. A diagnostic such as `Contract23_Receipt` identifies the affected exported name. Each union variant retains its own property names and writable keys. These checks catch a new `readonly` modifier that TypeScript assignment permits. Runtime behavior, nested property modifiers and changes in external peers need separate tests.

To compare the reference with a local build run

```sh
npm run build --workspace ./sdk
reference=$(mktemp -d)
node scripts/api/snapshot.mjs sdk > "$reference/observed.d.ts"
diff -u scripts/api/networks.d.ts "$reference/observed.d.ts"
```

The [network migration](../../sdk/guides/networks.md) retains the nine public entries. Existing Testnet operation records remain valid. Account handles and checkout keys now discriminate the deployment. Supply a Mainnet genesis on v2 handles. Use the exported `IncludedReceipt` from `@gotty/miden/operations` for a confirmed transaction and block. `Required<Receipt>` also requires the new optional network metadata, which older Testnet receipts omit. The two amount helpers accept a precision. Network probes, Guardian rotation and note restoration are checked by the [installed TypeScript consumer](../../sdk/tests/browser/consumer-types.ts). The new baseline includes previously reviewed additions so the comparison requires no per-type exceptions.

To add an export and keep the rest of the contract, declare its exact shape in [additions.d.ts](./additions.d.ts). The check merges that file into the reference, so a later change to the new export also fails.

For other intentional API changes, review the difference, add consumer tests, record the migration and replace the reference in a separate commit. Never regenerate it as part of CI.
