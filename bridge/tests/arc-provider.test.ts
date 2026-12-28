import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createArcBridge, directArc, fundingProvider, parseArcTransfer, prepareArcDeposit,
  type FundingRecord, type FundingServices, type FundingSubmission,
} from '../src/index.ts';
import { approvalHash, arcFixture, depositHash, proof, recipient, sender } from './arc-fixture.ts';

test('a legacy Arc receipt and a new deposit resume through the same provider and owner checks', async () => {
  const { services, state } = arcFixture();
  const provider = await fundingProvider(directArc.id, { transport: () => services.transport });
  const signal = new AbortController().signal;
  const input = { sender, recipient, amount: 1_000_000n, route: directArc.id };
  const draft = await provider.quote(input, signal);
  const old = prepareArcDeposit(input);
  assert.deepEqual(provider.parse(old, input), draft);
  assert.throws(() => provider.parse(draft, { ...input, recipient: sender }));
  assert.throws(() => provider.parse({ ...draft, output: '1' }, input));
  const pending = { ...old, approval: { afterBlock: '10' } };
  const restored = provider.parse(JSON.parse(JSON.stringify(pending)), input);
  assert.ok(Object.isFrozen(restored) && Object.isFrozen(restored.state));
  assert.equal(provider.evidence(restored).depositAttempted, false);
  const lost = provider.parse({ ...old, deposit: { afterBlock: '11' } }, input);
  assert.equal(provider.evidence(lost).depositAttempted, true);
  assert.ok(!('sourceHash' in provider.evidence(lost)));
  const status = await provider.check(restored, signal);
  assert.ok(!('approvalHash' in status));
  assert.equal(status.recoverHash, true);
  assert.equal(status.step, 'pending');
  state.approved = true;
  assert.equal((await provider.check(restored, signal)).step, 'deposit');
});

test('a recovered Arc approval survives an allowance outage and still requires a live allowance check', async () => {
  const { services, state } = arcFixture();
  const provider = await fundingProvider(directArc.id, { transport: () => services.transport });
  const signal = new AbortController().signal;
  const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
  const pending = { ...draft, approval: { afterBlock: '10' } };
  state.approved = true;
  state.allowanceOffline = true;
  const direct = await createArcBridge(services).check(pending, signal, approvalHash);
  assert.equal(direct.step, 'checkingAllowance');
  assert.equal(direct.transfer.approval?.hash, approvalHash);
  const recovered = await provider.check(provider.parse(pending, draft), signal, approvalHash);
  assert.equal(recovered.step, 'pending');
  assert.ok(!recovered.recoverHash);
  assert.equal(recovered.approvalHash, approvalHash);
  const restored = provider.parse(JSON.parse(JSON.stringify(recovered.transfer)), draft);
  assert.equal(provider.evidence(restored).approvalHash, approvalHash);
  await assert.rejects(provider.check(restored, signal), /Allowance unavailable/);
  state.allowanceOffline = false;
  const next = await provider.check(restored, signal);
  assert.equal(next.step, 'deposit');
  assert.equal(next.approvalHash, approvalHash);
});

test('both Arc APIs preserve every saved checkpoint before and after the wallet returns a hash', async () => {
  const { services, state } = arcFixture();
  const legacy = createArcBridge(services);
  const provider = await fundingProvider(directArc.id, { transport: () => services.transport });
  const signal = new AbortController().signal;
  const input = { sender, recipient, amount: 1_000_000n, route: directArc.id };
  let transfer = await provider.quote(input, signal);
  for (const step of ['approve', 'deposit'] as const) {
    const saved: FundingRecord[] = [];
    transfer = await provider.submit(transfer, step, {
      signal,
      async save(next) { saved.push(JSON.parse(JSON.stringify(next))); },
      async prepareWallet(_, _signal, call) { assert.ok(Object.isFrozen(call)); },
      async send(call) {
        assert.ok(Object.isFrozen(call));
        assert.throws(() => {
          // @ts-expect-error The wallet cannot change a reviewed call's native value.
          call.value = 1n;
        }, TypeError);
        return step === 'approve' ? approvalHash : depositHash;
      },
    });
    assert.equal(saved.length, 2);
    for (const checkpoint of saved) {
      const restored = parseArcTransfer(checkpoint, input);
      assert.deepEqual(provider.parse(restored, input), checkpoint);
      assert.equal((await provider.check(checkpoint, signal)).step, 'pending');
      assert.equal((await legacy.check(restored, signal)).step, step === 'approve' ? 'approving' : 'depositing');
      await assert.rejects(legacy.submit(restored, step, {
        signal, async prepareWallet() { assert.fail(); }, async save() { assert.fail(); }, async send() { return assert.fail(); },
      }), /Check this transfer/);
    }
    state.approved = true;
  }
});

test('an Arc attempt with an undefined hash resumes identically before and after JSON storage', async () => {
  const { services } = arcFixture();
  const legacy = createArcBridge(services);
  const provider = await fundingProvider(directArc.id, { transport: () => services.transport });
  const signal = new AbortController().signal;
  const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
  for (const key of ['approval', 'deposit'] as const) {
    const records = (hash: unknown) => {
      const state = { [key]: { afterBlock: '11', hash } };
      return [{ ...draft, ...state }, { ...draft, output: draft.amount, state }];
    };
    for (const record of records(undefined)) {
      const stored = JSON.parse(JSON.stringify(record));
      const parsed = parseArcTransfer(record, draft);
      assert.deepEqual(parsed, parseArcTransfer(stored, draft));
      assert.deepEqual(provider.parse(record, draft), provider.parse(stored, draft));
      assert.equal((await legacy.check(parsed, signal)).step, key === 'approval' ? 'approving' : 'depositing');
      assert.equal((await provider.check(provider.parse(record, draft), signal)).step, 'pending');
    }
    for (const hash of [null, '', '0x1234']) for (const record of records(hash)) {
      assert.throws(() => parseArcTransfer(record, draft), /Invalid Arc transaction checkpoint/);
      assert.throws(() => provider.parse(record, draft), /Invalid Arc transaction checkpoint/);
    }
  }
});

test('both Arc readers reject a mixture of flat and nested checkpoints', async () => {
  const provider = await fundingProvider(directArc.id);
  const input = { sender, recipient, amount: 1_000_000n, route: directArc.id };
  const draft = prepareArcDeposit(input);
  const attempt = { afterBlock: '11', hash: depositHash };
  const wrapped = provider.parse({ ...draft, deposit: attempt }, input);
  for (const bad of [{ ...wrapped, approval: attempt }, { ...wrapped, deposit: attempt }, { ...wrapped, state: [] },
    { ...wrapped, output: '1' }, { ...wrapped, state: { state: wrapped.state } },
    { ...wrapped, state: { deposit: { afterBlock: '-1' } } }]) {
    assert.throws(() => parseArcTransfer(bad, input), /Invalid Arc/);
    assert.throws(() => provider.parse(bad, input), /Invalid Arc/);
  }
});

test('the Arc adapter keeps the original discovery policy and read methods through manual recovery', async () => {
  const { services, state } = arcFixture();
  state.deposited = true;
  const host: FundingServices = {
    discoverArcDeposits: false,
    transport: () => services.transport,
    async fetch() { assert.equal(this, host); return Response.json({ attestations: [proof] }); },
    async getNoteBlock(id) { assert.equal(this, host); return services.getNoteBlock(id); },
  };
  const provider = await fundingProvider(directArc.id, host);
  host.discoverArcDeposits = true;
  host.fetch = async () => assert.fail('Read crossed sessions');
  const signal = new AbortController().signal;
  const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
  const pending = provider.parse({ ...draft, deposit: { afterBlock: '11' } }, draft);
  const status = await provider.check(pending, signal);
  assert.equal(status.sourceHash, undefined);
  assert.match(status.message, /original Arc hash/);
  const recovered = await provider.check(pending, signal, depositHash);
  assert.equal((await provider.check(recovered.transfer, signal)).step, 'delivered');
});

test('the Arc adapter saves a late wallet reply through the original session callbacks', async () => {
  const { services } = arcFixture();
  const provider = await fundingProvider(directArc.id, { transport: () => services.transport });
  const controller = new AbortController();
  const { signal } = controller;
  let saved = await provider.quote({ route: directArc.id, sender, recipient, amount: 1_000_000n }, signal);
  const host: FundingSubmission = {
    signal,
    async prepareWallet(_, active, call) {
      assert.equal(this, host);
      assert.equal(active, signal);
      assert.equal(call.value, 0n);
    },
    async save(next, previous) {
      assert.equal(this, host);
      assert.deepEqual(previous, saved);
      saved = next;
    },
    async send(_, active) {
      assert.equal(this, host);
      assert.equal(active, signal);
      controller.abort();
      this.signal = new AbortController().signal;
      this.save = async () => assert.fail('A late hash crossed sessions');
      return approvalHash;
    },
  };
  await assert.rejects(provider.submit(saved, 'approve', host), { name: 'AbortError' });
  assert.equal(provider.evidence(saved).approvalHash, approvalHash);
});
