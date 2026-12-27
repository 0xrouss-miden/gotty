import assert from 'node:assert/strict';
import type { Hex } from 'viem';

// Simulate a competing wallet transaction during either durable write.
// The first write precedes the wallet prompt. The second saves a local hash.
export function changeAllowanceOnSave<T>(save: (next: T, previous: T) => Promise<void>,
  stage: 'attempt' | 'signed', hash: Hex, change: () => void) {
  let writes = 0;
  return {
    async save(next: T, previous: T) {
      await save(next, previous);
      if (++writes === (stage === 'attempt' ? 1 : 2)) change();
    },
    async send(_call: unknown, _signal: AbortSignal, beforeBroadcast: (hash: Hex) => Promise<void>): Promise<Hex> {
      assert.equal(stage, 'signed', 'The wallet must not open for a stale attempt');
      await beforeBroadcast(hash);
      return assert.fail('Unexpected broadcast');
    },
  };
}
