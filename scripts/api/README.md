# Checking the public SDK contract

Run `npm run check:api` from the repository root after `npm ci`. The comparison uses the local TypeScript compiler and the nine package entry points. It works without Git history, a downloaded archive or a network connection. Both `npm run verify` and `npm run verify:package` check public types and runtime names. Full verification checks the types as soon as the first build finishes. The [runtime test](../../sdk/tests/public-api.test.ts) loads all nine entries.

The compiler enables exact optional property types. The structural check detects `any` on top-level fields and on immediate callback arguments and return types. A separate syntax check rejects explicit `any` at any depth in the SDK’s reachable emitted declarations. It skips external dependencies, comments and string literals. The installed consumer also checks the contextual type of the progress callback.

The [reference declarations](./dev.1.d.ts) come from the [dev.1 package](../../examples/VERIFICATION.md#development-build-0240-dev1) built at `4de250e`. Internal paths are in a separate namespace so both versions resolve the same external dependencies. These declarations are test data and never ship in the SDK.

The check compares export names and kinds, signatures and overloads, and public class members. It also compiles an application against both versions, checking mutual assignability and writable keys for exported types. The checker also compares constructor arguments, all public static overloads and the asset-only adapter. Generic proof options and wallet instances run at their defaults and with local, remote and mixed modes. It checks the printed signature of every overload. A diagnostic such as `Contract23_Receipt` identifies the affected exported name. Each union variant retains its own property names and writable keys. These checks catch a new `readonly` modifier that TypeScript assignment permits. Runtime behavior, nested property modifiers and changes in external peers need separate tests.

To reproduce the reference, first check the original archive against its published development checksum. From the repository root run

```sh
reference=$(mktemp -d)
tar xzf sdk/gotty-miden-0.24.0-dev.1.tgz -C "$reference"
node scripts/api/snapshot.mjs "$reference/package" > "$reference/observed.d.ts"
diff -u scripts/api/dev.1.d.ts "$reference/observed.d.ts"
```

The diff lists the changes accepted since dev.1. These are `getPrivateNoteFile`, `deliverPrivateNote` and `isPrivateNoteClaimed` on the session and an optional `saveNoteFile`.

To add an export and keep the rest of the contract, declare its exact shape in [additions.d.ts](./additions.d.ts). The check merges that file into the reference, so a later change to the new export also fails.

For other intentional API changes, review the difference, add consumer tests, record the migration and replace the reference in a separate commit. Never regenerate it as part of CI.
