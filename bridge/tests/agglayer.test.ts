import test from 'node:test';
import assert from 'node:assert/strict';
import {
  concatHex, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodePacked,
  erc20Abi, getAddress, keccak256, pad, parseAbi, toHex, zeroAddress, zeroHash, type Hex,
} from 'viem';
import {
  agglayerBridge, agglayerRoutes, createAgglayerProvider, type AgglayerExit, type AgglayerScan, type AgglayerServices,
} from '../src/providers/agglayer/provider.ts';
import { agglayerMint } from '../src/providers/agglayer/mint-scan.ts';
import { fundingProvider } from '../src/index.ts';
import { littleEndianWords } from '../src/miden/mint-note.ts';
import type { FundingCall, FundingRecord, FundingSubmission } from '../src/core/types.ts';
import { recipient, sender } from './arc-fixture.ts';
import { changeDuringDispatch } from './dispatch-fixture.ts';

const signal = new AbortController().signal;
const amount = 1000000000000000000n;
const destination = '0x000000004E6fb40fd2f6A55140Df2C42dfB5B700';
const abi = parseAbi([
  'event BridgeEvent(uint8 leafType,uint32 originNetwork,address originAddress,uint32 destinationNetwork,address destinationAddress,uint256 amount,bytes metadata,uint32 depositCount)',
  'function bridgeAsset(uint32,address,uint256,address,bool,bytes) payable',
]);

// Include hex letters so lookups exercise both prefix and payload casing.
const transactionHash = (attempt: number) => keccak256(toHex(attempt));

function fixture(asset = 0, getHeight = async () => 20) {
  const route = agglayerRoutes[asset];
  const token = getAddress(route.token ?? zeroAddress);
  let saved: FundingRecord;
  const state = { allowed: 0n, balance: amount, native: amount * 2n, paused: false, block: 1n,
    wrongEvent: false, mintBlock: undefined as number | undefined, attempts: [] as FundingCall[], lost: false, allowanceOffline: false };
  const id = pad('0x51');
  const services: AgglayerServices = {
    getHeight() { assert.equal(this, services); return getHeight(); },
    async scan(exit, from) {
      assert.equal(this, services);
      assert.deepEqual(exit, { count: 99, metadata: '0x', token, recipient, amount, destination, faucetId: route.faucetId, output: 100000000n });
      return state.mintBlock === undefined ? { from: from + 1 } : { from, noteId: id, block: state.mintBlock };
    },
    transport: () => custom({ async request({ method, params = [] }: { method: string; params?: unknown[] }) {
      const current = state.attempts.at(-1)!;
      const hash = transactionHash(state.attempts.length);
      switch (method) {
        case 'eth_chainId': return toHex(11155111);
        case 'eth_blockNumber': return toHex(state.block);
        case 'eth_getBalance': return toHex(state.native);
        case 'eth_estimateGas': return '0x40000';
        case 'eth_gasPrice': return '0x100';
        case 'eth_call': {
          const { data } = params[0] as { data: Hex };
          switch (data.slice(0, 10)) {
            case '0x15064c96': return pad(toHex(state.paused));
            case '0xdd62ed3e':
              if (state.allowanceOffline) throw new Error('Allowance unavailable');
              return pad(toHex(state.allowed));
            case '0x70a08231': return pad(toHex(state.balance));
            case '0x095ea7b3': return pad('0x01');
            default: return '0x';
          }
        }
        case 'eth_getTransactionByHash':
          assert.equal(params[0], hash);
          return { hash, blockNumber: toHex(state.block), blockHash: pad(toHex(state.block)),
            from: sender, to: current.to, input: current.data, value: toHex(current.value) };
        case 'eth_getTransactionReceipt': {
          if (hash !== params[0]) return null;
          const topics = encodeEventTopics({ abi, eventName: 'BridgeEvent' });
          const data = encodeAbiParameters(abi[0].inputs, [0, 0, token, state.wrongEvent ? 30 : 73, destination, amount, '0x', 99]);
          return { transactionHash: hash, status: '0x1', from: sender, to: current.to, blockNumber: toHex(state.block), blockHash: pad(toHex(state.block)),
            logs: [{ transactionHash: hash, blockNumber: toHex(state.block), blockHash: pad(toHex(state.block)),
              address: agglayerBridge, topics, data, removed: false }] };
        }
      }
      throw new Error('Unexpected request ' + method);
    } }, { retryCount: 0 }),
  };
  const bridge = createAgglayerProvider(services);
  const input = { route: route.id, sender, recipient, amount };
  const options: FundingSubmission = {
    signal,
    async prepareWallet(_, _signal, call) { assert.ok(Object.isFrozen(call)); },
    async save(next, previous) {
      assert.deepEqual(previous, saved);
      saved = JSON.parse(JSON.stringify(next));
    },
    async send(call) {
      assert.ok(Object.isFrozen(call));
      assert.ok(saved.state);
      state.attempts.push(call);
      state.block++;
      if (state.lost) throw new Error('Reply lost');
      return transactionHash(state.attempts.length);
    },
  };
  return { bridge, input, state, options, services, start: async () => saved = await bridge.quote(input, signal),
    resume: () => bridge.parse(saved, input), id };
}

test('the lazy provider accepts typed inline Agglayer height and scan callbacks', async () => {
  const { input, options, services, start, resume, id } = fixture();
  const provider = await fundingProvider(input.route, {
    transport: services.transport,
    async getHeight() { return 23; },
    async scan(exit, from, active) {
      assert.equal(exit.amount, amount);
      assert.equal(from, 23);
      assert.equal(active, signal);
      return { from, noteId: id, block: 24 };
    },
  });
  await provider.submit(await start(), 'deposit', options);
  assert.equal((await provider.check(resume(), signal)).noteId, id);
});

test('switching wallet sessions during Agglayer preflight cannot replace the original lifetime', async () => {
  const controller = new AbortController();
  const { bridge, options, start, state } = fixture(0, async () => {
    controller.abort();
    options.signal = signal;
    return 20;
  });
  options.signal = controller.signal;
  let saves = 0;
  options.save = async () => { saves++; };
  await assert.rejects(bridge.submit(await start(), 'deposit', options), { name: 'AbortError' });
  assert.equal(saves, 0);
  assert.equal(state.attempts.length, 0);
});

test('an in-flight submission keeps the original host methods and their receiver', async () => {
  const { bridge, options, start } = fixture();
  const saved: FundingRecord[] = [];
  const host: FundingSubmission = {
    signal,
    async prepareWallet() { assert.equal(this, host); },
    async save(next) { assert.equal(this, host); saved.push(next); },
    async send() { assert.equal(this, host); return pad('0x15'); },
  };
  const submitting = bridge.submit(await start(), 'deposit', host);
  Object.assign(host, options);
  const submitted = await submitting;
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[1], submitted);
  assert.deepEqual(bridge.evidence(saved[0]), { depositAttempted: true });
});

test('Sepolia ETH requires exact precision, records value, binds the exit and advances the scan cursor across reloads', async () => {
  const { bridge, state, start, resume, input, options, id } = fixture();
  await assert.rejects(bridge.quote({ ...input, amount: amount + 1n }, signal), /eight/);
  state.paused = true;
  await assert.rejects(start(), /paused/);
  state.paused = false;
  await start();
  assert.throws(() => bridge.parse({ ...resume(), output: '2' }, input));
  assert.equal((await bridge.check(resume(), signal)).step, 'deposit');
  await bridge.submit(resume(), 'deposit', options);
  const [tx] = state.attempts;
  assert.equal(tx.value, amount);
  assert.deepEqual(decodeFunctionData({ abi, data: tx.data }).args, [73, destination, amount, zeroAddress, true, '0x']);
  state.wrongEvent = true;
  await assert.rejects(bridge.check(resume(), signal), /exit/);
  state.wrongEvent = false;
  const pending = await bridge.check(resume(), signal);
  assert.equal(pending.step, 'pending');
  await options.save(pending.transfer, resume());
  state.mintBlock = 24;
  assert.equal((await bridge.check(resume(), signal)).noteId, id);
  await assert.rejects(bridge.submit(resume(), 'deposit', options));
  assert.equal(state.attempts.length, 1);
});

test('a late Agglayer mint must be at or beyond the saved scan cursor', async () => {
  const { bridge, options, start, resume, state, id } = fixture();
  await bridge.submit(await start(), 'deposit', options);
  // Scan blocks 20 through 24, reloading the saved checkpoint each time.
  for (let block = 20; block < 25; block++) {
    const saved = resume();
    const pending = await bridge.check(saved, signal);
    assert.equal(pending.step, 'pending');
    await options.save(pending.transfer, saved);
  }
  state.mintBlock = 24;
  const stale = await bridge.check(resume(), signal);
  assert.equal(stale.step, 'pending');
  assert.deepEqual(stale.transfer, resume());

  state.mintBlock = 25;
  const delivered = await bridge.check(resume(), signal);
  assert.equal(delivered.step, 'delivered');
  assert.equal(delivered.noteId, id);
  assert.equal(delivered.block, 25);
  assert.equal(state.attempts.length, 1);
});

test('a cached or partial Agglayer scan cannot move the checkpoint across a reload', async () => {
  const { input, options, start, resume, services, id, state } = fixture();
  const cached = { from: 24, noteId: id, block: 24 };
  let reply: AgglayerScan = cached;
  const provider = await fundingProvider(input.route, {
    transport: services.transport,
    async getHeight() { return 25; },
    async scan() { return reply; },
  });
  await provider.submit(await start(), 'deposit', options);
  const original = resume();
  // Saving the first cached reply must never make that same mint eligible.
  const staleOrIncomplete: AgglayerScan[] = [
    cached, cached, { from: 24 }, { from: 24, noteId: id, block: 25 },
    { from: 27, noteId: id, block: 24 },
    // @ts-expect-error A mint needs its inclusion block, even if a JavaScript callback omits it.
    { from: 27, noteId: id },
    // @ts-expect-error An inclusion block alone cannot identify the mint.
    { from: 27, block: 26 },
    { from: 27, noteId: id, block: 0x100000000 }, { from: 27, noteId: '0x42', block: 26 },
  ];
  for (const result of staleOrIncomplete) {
    reply = result;
    const saved = resume();
    const status = await provider.check(saved, signal);
    assert.equal(status.step, 'pending');
    await options.save(status.transfer, saved);
    assert.deepEqual(resume(), original);
  }
  for (const from of [-1, 25.5, NaN, 0x100000000]) {
    reply = { from };
    await assert.rejects(provider.check(resume(), signal), /Invalid Agglayer scan cursor/);
  }
  reply = { from: 25, noteId: id, block: 25 };
  const delivered = await provider.check(resume(), signal);
  assert.equal(delivered.step, 'delivered');
  assert.equal(delivered.noteId, id);
  assert.equal(delivered.block, 25);
  assert.equal(state.attempts.length, 1);
});

test('older Agglayer deposits reopen without an approval hash and only token deposits can retain one', async () => {
  const { bridge, input, start } = fixture(1);
  const draft = await start();
  const legacy = { ...draft, state: { action: 'deposit', after: '1', from: 20, hash: pad('0x02') } };
  assert.deepEqual(bridge.parse(legacy, input), legacy);
  assert.deepEqual(bridge.evidence(legacy), { depositAttempted: true, sourceHash: legacy.state.hash });
  const missing = bridge.parse({ ...legacy, state: { ...legacy.state, hash: zeroHash, approvalHash: zeroHash } }, input);
  assert.deepEqual(bridge.evidence(missing), { depositAttempted: true });
  assert.equal((await bridge.check(missing, new AbortController().signal)).recoverHash, true);
  const approvalHash = pad('0x01');
  const saved = { ...legacy, state: { ...legacy.state, approvalHash } };
  assert.deepEqual(bridge.parse(saved, input), saved);
  for (const invalid of [
    { ...saved, route: agglayerRoutes[0].id },
    { ...saved, state: { ...saved.state, approvalHash: 'invalid' } },
    { ...saved, state: { action: 'approve', after: '1', approvalHash } },
  ]) assert.throws(() => bridge.parse(invalid, input), /checkpoint/);
});

test('Agglayer rechecks Sepolia gas and token balances before dispatch and local broadcast', async () => {
  for (const asset of [0, 1]) {
    for (const stage of ['prepare', 'attempt', 'signed'] as const) {
      const { bridge, options, start, resume, state } = fixture(asset);
      state.allowed = amount;
      const draft = await start();
      const hash = pad('0x03');
      const changes = changeDuringDispatch(options.save, stage, hash, () => {
        if (asset === 0) state.native = amount;
        else state.balance = amount - 1n;
      });
      await assert.rejects(bridge.submit(draft, 'deposit', { ...options, ...changes }), /Sepolia ETH|Sepolia USDC/);
      if (stage === 'signed') assert.equal(bridge.evidence(resume()).sourceHash, hash);
      else assert.deepEqual(resume(), draft);
    }
  }
});

test('Agglayer rechecks the allowance after saving a reset, approval or deposit', async () => {
  for (const action of ['reset', 'approve', 'deposit'] as const) {
    for (const stage of ['attempt', 'signed'] as const) {
      const { bridge, state, start, resume, options } = fixture(1);
      state.allowed = action === 'reset' ? 1n : action === 'deposit' ? amount : 0n;
      const draft = await start();
      const hash = pad('0x03');
      const changes = changeDuringDispatch(options.save, stage, hash, () => {
        state.allowed = action === 'deposit' ? 0n : amount;
      });
      await assert.rejects(bridge.submit(draft, action, { ...options, ...changes }), /allowance changed/);
      if (stage === 'attempt') assert.deepEqual(resume(), draft);
      else assert.equal(bridge.evidence(resume())[action === 'deposit' ? 'sourceHash' : 'approvalHash'], hash);
    }
  }
});

test('Agglayer keeps the saved hash spelling when a receipt confirms the same transaction', async () => {
  const { bridge, options, start, resume, state } = fixture(1);
  const send: FundingSubmission['send'] = async (...args) => (await options.send(...args)).toUpperCase() as Hex;
  await bridge.submit(await start(), 'approve', { ...options, send });
  state.allowed = amount;
  const approval = resume();
  const ready = await bridge.check(approval, signal);
  assert.equal(ready.step, 'deposit');
  assert.equal(ready.approvalHash, transactionHash(1).toUpperCase());
  assert.deepEqual(ready.transfer, approval);

  await bridge.submit(ready.transfer, 'deposit', { ...options, send });
  const deposit = resume();
  const pending = await bridge.check(deposit, signal);
  assert.equal(pending.step, 'pending');
  assert.equal(pending.sourceHash, transactionHash(2).toUpperCase());
  assert.equal(bridge.evidence(pending.transfer).sourceHash, pending.sourceHash);
  assert.equal(pending.approvalHash, ready.approvalHash);
  state.mintBlock = 24;
  const delivered = await bridge.check(pending.transfer, signal);
  assert.equal(delivered.step, 'delivered');
  assert.deepEqual(delivered.transfer, pending.transfer);
  assert.equal(state.attempts.length, 2);
});

test('a wallet that adjusts a reset to a sufficient cap keeps its approval link through deposit and reload', async () => {
  const { bridge, options, start, resume, state } = fixture(1);
  state.allowed = 1n;
  await bridge.submit(await start(), 'reset', options);
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [agglayerBridge, amount] });
  state.attempts[0] = { ...state.attempts[0], data };
  state.allowed = amount;
  const ready = await bridge.check(resume(), signal);
  assert.equal(ready.step, 'deposit');
  assert.equal(ready.approvalHash, transactionHash(1));
  await bridge.submit(ready.transfer, 'deposit', options);
  assert.equal(bridge.evidence(resume()).approvalHash, ready.approvalHash);
  assert.equal((await bridge.check(resume(), signal)).approvalHash, ready.approvalHash);
});

for (const action of ['reset', 'approve'] as const) {
  test('Agglayer preserves the recovered hash through an allowance outage (' + action + ')', async () => {
    const { bridge, state, start, resume, options } = fixture(1);
    state.allowed = action === 'reset' ? 1n : 0n;
    state.lost = true;
    await assert.rejects(bridge.submit(await start(), action, options), /lost/);
    state.allowanceOffline = true;
    const recovered = await bridge.check(resume(), signal, transactionHash(1));
    assert.equal(recovered.step, 'pending');
    assert.ok(!recovered.recoverHash);
    assert.equal(recovered.approvalHash, transactionHash(1));
    await options.save(recovered.transfer, resume());
    assert.equal(bridge.evidence(resume()).approvalHash, transactionHash(1));
    await assert.rejects(bridge.check(resume(), signal), /Allowance unavailable/);
    state.allowanceOffline = false;
    state.allowed = action === 'reset' ? 0n : amount;
    const next = await bridge.check(resume(), signal);
    assert.equal(next.step, action === 'reset' ? 'approve' : 'deposit');
    assert.equal(next.approvalHash, transactionHash(1));
    assert.equal(state.attempts.length, 1);
  });
}

test('Sepolia token deposits reset partial approvals, never replay a lost reply and verify manual recovery', async () => {
  const { bridge, state, start, resume, options } = fixture(1);
  state.allowed = 1n;
  await start();
  await bridge.submit(resume(), 'reset', options);
  state.allowed = 0n;
  await bridge.submit(resume(), 'approve', options);
  const approved = resume();
  assert.ok(Object.isFrozen(approved) && Object.isFrozen(approved.state));
  assert.deepEqual(bridge.evidence(approved), { depositAttempted: false, approvalHash: transactionHash(2) });
  state.allowed = amount;
  state.lost = true;
  await assert.rejects(bridge.submit(resume(), 'deposit', options), /lost/);
  assert.deepEqual(bridge.evidence(resume()), { depositAttempted: true, approvalHash: transactionHash(2) });
  const pending = await bridge.check(resume(), signal);
  assert.equal(pending.recoverHash, true);
  assert.equal(pending.approvalHash, transactionHash(2));
  await assert.rejects(bridge.submit(resume(), 'deposit', options));
  await assert.rejects(bridge.check(resume(), signal, transactionHash(1)), /receipt/);
  const recovered = await bridge.check(resume(), signal, `0x${transactionHash(3).slice(2).toUpperCase()}`);
  assert.equal(recovered.sourceHash, transactionHash(3));
  await options.save(recovered.transfer, resume());
  assert.equal((await bridge.check(resume(), signal)).approvalHash, transactionHash(2));
  assert.deepEqual(bridge.evidence(resume()), { depositAttempted: true, sourceHash: transactionHash(3), approvalHash: transactionHash(2) });
  assert.equal(state.attempts.length, 3);
  assert.equal(state.attempts[2].value, 0n);
});

test('the Agglayer mint binds the 32-level exit path, global index, leaf and scaled amount', async () => {
  const exit: AgglayerExit = { count: 0, token: zeroAddress, destination, recipient, metadata: '0x', amount,
    faucetId: agglayerRoutes[0].faucetId, output: 100000000n };
  const leaf = encodePacked(['uint8', 'uint32', 'address', 'uint32', 'address', 'uint256', 'bytes32'],
    [0, 0, zeroAddress, 73, destination, amount, keccak256('0x')]);
  let root = keccak256(leaf);
  for (let i = 0; i < 32; i++) root = keccak256(concatHex([root, pad('0x00')]));
  const proof = [...Array<bigint>(512).fill(0n), ...littleEndianWords(pad(toHex(1n << 64n))),
    ...littleEndianWords(root), ...Array<bigint>(8).fill(0n)];
  const items = [...proof, 0n, ...littleEndianWords(`0x${leaf.slice(4)}`), 0n, 0n, 0n, exit.output];
  assert.match((await agglayerMint(exit, items))!, /^0x[0-9a-f]{64}$/);
  for (const pos of [0, 513, 520, 536, 568]) {
    const changed = items.slice();
    changed[pos]++;
    assert.equal(await agglayerMint(exit, changed), undefined);
  }
});
