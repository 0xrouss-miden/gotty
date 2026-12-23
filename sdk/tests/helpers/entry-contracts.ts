import { test, type TestContext } from 'node:test';

// The demo loads source while apps install the compiled package. Run the same contracts on both.
export function entryContracts<T>(source: T, packaged: T) {
  return (name: string, run: (t: TestContext, api: T) => Promise<void>) => {
    for (const [label, api] of [['source', source], ['packaged', packaged]] as const) {
      test(label + ' · ' + name, { timeout: 5_000 }, t => run(t, api));
    }
  };
}
