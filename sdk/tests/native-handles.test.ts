import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesSerializedBytes, nativeHandleScope, withNativeHandles } from '../src/miden/native-handles.ts';

test('nested native handles are released in reverse order even when validation fails', () => {
  const released: string[] = [];
  const failure = new Error('Mismatched commitment');
  assert.throws(() => withNativeHandles(own => {
    own({ free() { released.push('summary'); } });
    own({ free() { released.push('commitment'); } });
    assert.deepEqual(released, []);
    throw failure;
  }), error => error === failure);
  assert.deepEqual(released, ['commitment', 'summary']);
});

test('an explicit native scope keeps handles alive until the awaited work finishes', async () => {
  const scope = nativeHandleScope();
  let released = false;
  try {
    scope.own({ free() { released = true; } });
    await Promise.resolve();
    assert.equal(released, false);
  } finally { scope.close(); }
  assert.equal(released, true);
});

test('native serialization compares the exact byte window in a larger record', () => {
  const record = new Uint8Array([1, 2, 3, 4]);
  const commitment = { serialize: () => new Uint8Array([2, 3]) };
  assert.equal(matchesSerializedBytes(commitment, record.subarray(1, 3)), true);
  assert.equal(matchesSerializedBytes(commitment, record.subarray(1)), false);
  assert.equal(matchesSerializedBytes(commitment, record.subarray(1, 2)), false);
  assert.equal(matchesSerializedBytes(commitment, record.subarray(2)), false);
});
