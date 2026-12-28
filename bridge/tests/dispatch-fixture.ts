import assert from 'node:assert/strict';
import type { Hex } from 'viem';

// Simulate changed chain state during wallet preparation or a durable write.
// The first write precedes the wallet prompt. The second saves a local hash.
export function changeDuringDispatch<T>(save: (next: T, previous: T) => Promise<void>,
  stage: 'prepare' | 'attempt' | 'signed', hash: Hex, change: () => void) {
  let writes = 0;
  return {
    ...(stage === 'prepare' && { async prepareWallet() { change(); } }),
    async save(next: T, previous: T) {
      assert.notEqual(stage, 'prepare', 'A stale review must stop before saving an attempt');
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
