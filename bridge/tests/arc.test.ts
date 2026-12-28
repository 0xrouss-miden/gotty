import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFunctionData, erc20Abi, getAddress, pad, parseAbi, zeroHash, type Hex } from 'viem';
import {
  WalletRequestDeclinedError, BridgeError, createArcBridge, parseArcTransfer, prepareArcDeposit, type ArcSubmission, type ArcTransfer,
} from '@gotty/bridge';
import { approvalHash, arcFixture, depositHash, noteId, proof, recipient, reserve, sender, token } from './arc-fixture.ts';
import { changeDuringDispatch } from './dispatch-fixture.ts';

const input = { sender, recipient, amount: 1_000_000n };
const draft = prepareArcDeposit(input);
const signal = new AbortController().signal;

function fixture() {
  const { services, state } = arcFixture();
  let json = JSON.stringify(draft);
  let prompts = 0;
  const load = () => parseArcTransfer(JSON.parse(json), input);
  const options: ArcSubmission = {
    signal,
    async prepareWallet(address) { assert.equal(address, getAddress(sender)); },
    async save(next, previous) {
      if (JSON.stringify(previous) !== json) throw new Error('conflicting checkpoint');
      json = JSON.stringify(next);
    },
    async send(call) {
      prompts++;
      assert.equal(call.chainId, 5042002);
      assert.equal(call.from, getAddress(sender));
      state.input = call.data;
      if (call.to === token) {
        assert.deepEqual(load().approval, { afterBlock: '10' });
        const approval = decodeFunctionData({ abi: erc20Abi, data: call.data });
        assert.equal(approval.functionName, 'approve');
        assert.deepEqual(approval.args, [reserve, input.amount]);
        return approvalHash;
      }
      assert.equal(call.to, reserve);
      assert.deepEqual(load().deposit, { afterBlock: '11' });
      const deposit = decodeFunctionData({ abi: parseAbi(['function depositToRemote(uint256,uint32,bytes32,address,uint256,bytes)']), data: call.data });
      assert.deepEqual(deposit.args, [input.amount, 10007, pad('0x4e6fb40fd2f6a55140df2c42dfb5b700'), token, 0n, '0x']);
      return depositHash;
    },
  };
  return { load, options, state, prompts: () => prompts, connect: () => createArcBridge(services) };
}

test('a saved transfer pins the route, owner, units and checkpoints', () => {
  for (const change of [{ route: 'mainnet' }, { sender: token }, { recipient: '0x1234' }, { approval: { afterBlock: '1', hash: '0x' } },
    { deposit: { afterBlock: '-1' } }, ...['-1', '00', '0', '1.0', '1e5', '9223372036854775808'].map(amount => ({ amount }))]) {
    assert.throws(() => parseArcTransfer({ ...draft, ...change }, input), BridgeError);
  }
  assert.throws(() => parseArcTransfer(draft, { sender, recipient: sender }), BridgeError);
  assert.deepEqual(parseArcTransfer({ ...draft, spender: sender, rpc: 'invalid' }, input), draft);
  assert.ok(Object.isFrozen(draft));
});

test('reload between every step verifies the original deposit and exact Miden P2ID inclusion', async () => {
  const { state, connect, load, options, prompts } = fixture();
  const check = () => connect().check(load(), signal);
  assert.equal((await check()).step, 'approve');
  await assert.rejects(connect().submit(load(), 'deposit', options), BridgeError);
  await connect().submit(load(), 'approve', options);
  assert.equal(load().approval?.hash, approvalHash);
  assert.equal((await check()).step, 'approving');
  await assert.rejects(connect().submit(load(), 'approve', options), BridgeError);
  state.approved = true;
  assert.equal((await check()).step, 'deposit');
  await connect().submit(load(), 'deposit', options);
  assert.equal(load().deposit?.hash, depositHash);
  assert.equal((await check()).step, 'depositing');
  await assert.rejects(connect().submit(load(), 'deposit', options), BridgeError);
  state.deposited = true;
  state.attestations = [];
  assert.equal((await check()).step, 'attesting');
  state.attestations = [proof];
  state.block = undefined;
  assert.deepEqual(await check(), { step: 'delivering', transfer: load(), noteId });
  state.block = 75;
  assert.deepEqual(await check(), { step: 'delivered', transfer: load(), noteId, block: 75 });
  assert.equal(prompts(), 2);
});

test('wrong network, issuer, balance or failed persistence cannot dispatch a call', async () => {
  for (const patch of [{ chain: 1 }, { registered: false }, { remote: pad('0xff') }, { balance: input.amount }]) {
    const { state, connect, options, prompts } = fixture();
    Object.assign(state, patch);
    await assert.rejects(connect().submit(draft, 'approve', options), BridgeError);
    assert.equal(prompts(), 0);
  }
  const { connect, options, prompts } = fixture();
  await assert.rejects(connect().submit(draft, 'approve', { ...options, async save() { throw new Error('full'); } }), /full/);
  const abort = new AbortController();
  await assert.rejects(connect().submit(draft, 'approve', { ...options, signal: abort.signal, async prepareWallet() { abort.abort(); } }), { name: 'AbortError' });
  assert.equal(prompts(), 0);
});

test('Arc rechecks the Miden issuer, domain and gas balance before dispatch and local broadcast', async () => {
  for (const stage of ['prepare', 'attempt', 'signed'] as const) {
    for (const patch of [{ remote: pad('0xff') }, { registered: false }, { balance: input.amount }]) {
      const { state, connect, load, options } = fixture();
      state.approved = true;
      const changes = changeDuringDispatch(options.save, stage, depositHash, () => Object.assign(state, patch));
      await assert.rejects(connect().submit(draft, 'deposit', { ...options, ...changes }), /issuer|pay gas/);
      if (stage === 'signed') assert.equal(load().deposit?.hash, depositHash);
      else assert.deepEqual(load(), draft);
    }
  }
});

test('Arc rechecks the allowance after saving the attempt and the signed hash', async () => {
  for (const action of ['approve', 'deposit'] as const) {
    for (const stage of ['attempt', 'signed'] as const) {
      const { state, connect, load, options } = fixture();
      const hash = action === 'deposit' ? depositHash : approvalHash;
      state.approved = action === 'deposit';
      const changes = changeDuringDispatch(options.save, stage, hash, () => { state.approved = !state.approved; });
      await assert.rejects(connect().submit(draft, action, { ...options, ...changes }), /allowance changed/);
      if (stage === 'attempt') assert.deepEqual(load(), draft);
      else assert.equal(load()[action === 'deposit' ? 'deposit' : 'approval']?.hash, hash);
    }
  }
});

test('decline releases the checkpoint, a lost reply preserves it and an old tab cannot dispatch', async () => {
  const { connect, state, options, load, prompts } = fixture();
  await assert.rejects(connect().submit(draft, 'approve', { ...options, async send() { throw new WalletRequestDeclinedError(); } }), WalletRequestDeclinedError);
  assert.deepEqual(load(), draft);
  await assert.rejects(connect().submit(draft, 'approve', { ...options, async send() { throw new Error('lost'); } }), /lost/);
  assert.equal((await connect().check(load(), signal)).step, 'approving');
  await assert.rejects(connect().submit(draft, 'approve', options), /conflicting/);
  state.approved = true;
  assert.equal((await connect().check(load(), signal)).step, 'deposit');
  assert.equal(prompts(), 0);
});

test('only one tab can dispatch and a wallet reply after logout still saves its original hash', async () => {
  const { connect, options, load, prompts } = fixture();
  const first = new AbortController();
  const results = await Promise.allSettled([first, new AbortController()].map(controller =>
    connect().submit(draft, 'approve', {
      ...options, signal: controller.signal,
      async send(...args) {
        const hash = await options.send(...args);
        controller.abort();
        return hash;
      },
    })));
  assert.ok(results.every(result => result.status === 'rejected'));
  assert.equal(prompts(), 1);
  assert.equal(load().approval?.hash, approvalHash);
  assert.equal((await connect().check(load(), signal)).step, 'approving');
});

test('a session ended while saving before dispatch can release the unsent attempt', async () => {
  const { connect, options, load, prompts } = fixture();
  const controller = new AbortController();
  await assert.rejects(connect().submit(draft, 'approve', {
    ...options, signal: controller.signal,
    async save(next, previous) {
      await options.save(next, previous);
      controller.abort();
    },
  }), { name: 'AbortError' });
  assert.deepEqual(load(), draft);
  assert.equal(prompts(), 0);
});

test('a wallet placeholder leaves one pending Arc deposit recoverable by its matching event', async () => {
  const { state, connect, options, load, prompts } = fixture();
  state.approved = true;
  await assert.rejects(connect().submit(draft, 'deposit', {
    ...options, async send(...args) { await options.send(...args); return zeroHash; },
  }), /valid transaction hash/);
  const pending = load();
  assert.deepEqual(pending.deposit, { afterBlock: '11' });
  const legacy = parseArcTransfer({ ...pending, deposit: { afterBlock: '11', hash: zeroHash.toUpperCase() } }, input);
  assert.deepEqual(legacy, pending);
  await assert.rejects(connect().check(legacy, signal, zeroHash), /transaction hash/);
  await assert.rejects(connect().submit(legacy, 'deposit', options), BridgeError);
  state.deposited = true;
  const recovered = await connect().check(legacy, signal);
  assert.equal(recovered.step, 'attesting');
  assert.equal(recovered.transfer.deposit?.hash, depositHash);
  assert.equal(prompts(), 1);
});

test('recover a missing deposit hash only from one matching event or a checked transaction', async () => {
  const { state, connect, options, load, prompts } = fixture();
  state.approved = true;
  await assert.rejects(connect().submit(draft, 'deposit', {
    ...options, async send(...args) { await options.send(...args); throw new Error('lost'); },
  }), /lost/);
  assert.equal((await connect().check(load(), signal)).step, 'depositing');
  state.deposited = true;
  const status = await connect().check(load(), signal);
  assert.equal(status.step, 'attesting');
  assert.equal(status.transfer.deposit?.hash, depositHash);
  assert.equal((await connect().check(status.transfer, signal)).step, 'delivered');
  const { logs } = state;
  state.logs = [];
  assert.equal((await connect().check(load(), signal)).step, 'depositing');
  await assert.rejects(connect().check(load(), signal, approvalHash), BridgeError);
  state.logs = logs;
  assert.deepEqual(await connect().check(load(), signal, depositHash), status);
  assert.deepEqual(await connect().check(load(), signal, depositHash.toUpperCase() as Hex), status);
  state.input = '0x';
  await assert.rejects(connect().check(load(), signal, depositHash), /reviewed Arc call/);
  assert.equal(prompts(), 1);
});

test('a later identical deposit cannot supply a missing or replacement hash when discovery is disabled', async () => {
  const { services, state } = arcFixture();
  state.deposited = true;
  const host = { ...services, discoverArcDeposits: false };
  const bridge = createArcBridge(host);
  host.discoverArcDeposits = true;
  for (const hash of [undefined, pad('0xfa')]) {
    const saved = parseArcTransfer({ ...draft, deposit: { afterBlock: '11', ...(hash && { hash }) } }, input);
    assert.deepEqual(await bridge.check(saved, signal), { step: 'depositing', transfer: saved });
    const recovered = await bridge.check(saved, signal, depositHash);
    assert.equal(recovered.transfer.deposit?.hash, depositHash);
    assert.equal((await bridge.check(recovered.transfer, signal)).step, 'delivered');
  }
});

test('Arc retains the original read methods and their receiver when the host reuses its options', async () => {
  const { services, state } = arcFixture();
  state.deposited = true;
  const host = {
    transport: services.transport,
    async getAttestation(hash: Hex) {
      assert.equal(this, host);
      return services.getAttestation(hash);
    },
    async getNoteBlock(id: Hex) {
      assert.equal(this, host);
      return services.getNoteBlock(id);
    },
  };
  const bridge = createArcBridge(host);
  host.getNoteBlock = async () => assert.fail('Read crossed sessions');
  const saved = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };
  assert.equal((await bridge.check(saved, signal)).step, 'delivered');
});

test('a local signer saves the hash before broadcast and a late response stays with its original account', async () => {
  const { state, connect, options, load } = fixture();
  state.approved = true;
  const controller = new AbortController();
  await assert.rejects(connect().submit(draft, 'deposit', { ...options, signal: controller.signal,
    async send(_call, _signal, beforeBroadcast) {
      await beforeBroadcast(depositHash);
      assert.equal(load().deposit?.hash, depositHash);
      controller.abort();
      return depositHash;
    },
  }), { name: 'AbortError' });
  assert.equal((await connect().check(load(), signal)).step, 'depositing');
});

test('reverts, a mismatched deposit, invalid Circle data or missing inclusion cannot prove delivery', async () => {
  const { state, connect } = fixture();
  state.approved = state.deposited = true;
  const transfer: ArcTransfer = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };
  const check = () => connect().check(transfer, signal);
  state.reverted = true;
  const original = state.input;
  state.input = '0x1234';
  await assert.rejects(check(), /reviewed Arc call/);
  state.input = original;
  assert.deepEqual(await check(), { step: 'reverted', action: 'deposit', transfer });
  state.reverted = false;
  const [event] = state.logs;
  state.logs = [{ ...event, address: sender }];
  await assert.rejects(check(), /xReserve event/);
  state.logs = [{ ...event, blockHash: depositHash }];
  await assert.rejects(check(), /xReserve event/);
  state.logs = [event];
  for (const attestations of [[proof, proof], [{ ...proof, attestation: '0x' }],
    [{ ...proof, payload: proof.payload.replace('f4240', 'f4241') }]]) {
    state.attestations = attestations;
    await assert.rejects(check(), /attestation/);
  }
  state.attestations = [proof];
  state.block = -1;
  await assert.rejects(check(), /inclusion block/);
});

test('a Circle outage preserves the original hash and never makes a second deposit available', async t => {
  const { services, state } = arcFixture();
  const transfer: ArcTransfer = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };
  state.deposited = true;
  const bridge = createArcBridge({ transport: services.transport, getNoteBlock: services.getNoteBlock });
  let code = 404;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://xreserve-api-testnet.circle.com/v1/attestations?txHash=' + depositHash);
    return Response.json({ attestations: [proof] }, { status: code });
  });
  assert.equal((await bridge.check(transfer, signal)).step, 'attesting');
  code = 503;
  await assert.rejects(bridge.check(transfer, signal), /Circle is unavailable/);
  code = 200;
  assert.equal((await bridge.check(transfer, signal)).step, 'delivered');
});

test('a wallet-adjusted spending cap changes the next review, never the spender', async () => {
  const { connect, load, state, options, prompts } = fixture();
  await connect().submit(draft, 'approve', options);
  state.approved = true;
  state.cap = 500_000n;
  assert.equal((await connect().check(load(), signal)).step, 'expired');
  state.cap = 2_000_000n;
  assert.equal((await connect().check(load(), signal)).step, 'deposit');
  state.spender = token;
  await assert.rejects(connect().check(load(), signal), /reviewed Arc call/);
  assert.equal(prompts(), 1);
});

test('a replacement Arc deposit must match the pending nonce or a dropped original', async () => {
  const { state, connect, load, prompts, options } = fixture();
  const original = pad('0xfA');
  state.approved = true;
  await connect().submit(draft, 'deposit', { ...options, async send(...args) {
    await options.send(...args);
    return original;
  } });
  state.deposited = true;
  state.replacementNonce = 8;
  await assert.rejects(connect().check(load(), signal, depositHash), /replacement/);
  state.replacementNonce = 7;
  const found = await connect().check(load(), signal);
  assert.equal(found.step, 'attesting');
  assert.equal(found.transfer.deposit?.hash, depositHash);
  assert.equal((await connect().check(found.transfer, signal)).step, 'delivered');
  assert.equal(prompts(), 1);
});

test('a matching event cannot replace a known Arc hash without a verified nonce', async () => {
  const { services, state } = arcFixture();
  const original = pad('0xfa');
  const saved = { ...draft, deposit: { afterBlock: '11', hash: original } };
  const bridge = createArcBridge(services);
  state.deposited = true;
  state.replacementNonce = 8;
  const other = await bridge.check(saved, signal);
  assert.equal(other.step, 'depositing');
  assert.equal(other.transfer.deposit?.hash, original);

  state.originalVisible = false;
  const first = await bridge.check(saved, signal);
  const next = await bridge.check(JSON.parse(JSON.stringify(first.transfer)), signal);
  assert.equal(first.step, 'depositing');
  assert.equal(next.step, 'depositing');
  assert.deepEqual(next.transfer, saved);
  const recovered = await bridge.check(next.transfer, signal, depositHash);
  assert.equal(recovered.transfer.deposit?.hash, depositHash);
  assert.equal(recovered.step, 'attesting');
});
