# Gotty SDK changes

## Unreleased

## 0.24.0-dev.3

- Recover a public USDCx order in another browser using the durable payment guide and the app’s stored operation. The SQLite example keeps one reservation through a server restart.
- Keep the Miden client’s original methods during note preparation. Route Guardian maintenance requests through the same compatibility adapter as payment approvals.
- Verify the nine package entry points against dev.1, including generic wallet modes, overloads and exact optional inputs. CI covers Node 22, 24 and 26, Vite and Next.js.
- Prepare a private candidate with a versioned package, checksum, verification record and wallet checklist.

## 0.24.0-dev.2

- Reorganize the SDK by responsibility while preserving the public imports and version 1 operation records.
- Protect payment and recovery callbacks across asynchronous wallet prompts. See the [dev.2 checks](./examples/README.md#development-build-0240-dev2).
