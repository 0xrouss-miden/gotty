import assert from 'node:assert/strict';
import { prepareArcDeposit } from '../../../bridge/src/index.ts';
import { depositHash, issuer, noteId, recipient, sender } from '../../../bridge/tests/arc-fixture.ts';
import { claimCheckpoint, savedClaim } from '../../../demo/src/funding/claim-journal.ts';
import { fundingKey } from '../../../demo/src/funding/transfer-journal.ts';

export const word = n => '0x' + n.toString(16).padStart(64, '0');
export const key = fundingKey(sender, recipient);
export const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
export const deposit = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };
export const review = {
  kind: 'claim', visibility: 'public', noteId, faucetId: issuer, amount: 1_000_000n,
  operation: { version: 1, network: 'testnet', accountId: recipient, guardianCommitment: word(30),
    proposalId: word(31), nonce: 1, scanFrom: 98, approvalExpiresAt: 130 },
};
export const delivery = { step: 'delivered', noteId, block: 100 };

// Exercise the demo's first authorization checkpoint, including the prompt
// lock. A prior attempt stays pending until a test explicitly resolves it.
export async function reserveClaim(evmAddress, claim, signal, noteSender) {
  const wallet = {
    id: claim.operation.accountId,
    async getOperationStatus() { return { status: 'pending' }; },
    cancelReview() {},
  };
  const checkpoint = await claimCheckpoint(wallet, evmAddress, claim, signal, noteSender);
  if (!checkpoint) return;
  const verify = () => checkpoint.verify(claim.operation, signal);
  if (checkpoint.withPrompt) await checkpoint.withPrompt(verify);
  else await verify();
  return savedClaim(fundingKey(evmAddress, wallet.id), claim.noteId, wallet.id);
}

// The browser tests exercise real Web Locks. Here we can place a competing
// write or a session abort exactly between the read and the lock callback.
export function journal(t, initial = deposit) {
  class Storage {
    getItem(id) { return this[id] ?? null; }
    setItem(id, value) { this[id] = String(value); }
    removeItem(id) { delete this[id]; }
  }
  const storage = new Storage();
  const controller = new AbortController();
  let prompting = false;
  const locks = {
    async request(name, options, run) {
      if (run) {
        assert.equal(name, key + '/prompt');
        assert.equal(options.ifAvailable, true);
        if (prompting) return run(null);
        prompting = true;
        try { return await run({ name }); }
        finally { prompting = false; }
      }
      assert.equal(name, key);
      locks.beforeWrite?.();
      return options();
    },
  };
  for (const [name, value] of Object.entries({ navigator: { locks }, localStorage: storage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
  }
  storage.setItem(key, JSON.stringify(initial));
  return { storage, locks, controller, signal: controller.signal };
}
