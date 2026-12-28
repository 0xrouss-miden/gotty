import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { directArc } from '@gotty/bridge';
import { verifyClaim, verifySettlement, verifySource } from './verify.mjs';

export function testAmount(route) {
  if (route.id === directArc.id) return 500_000n;
  if (route.symbol === 'ETH') return 10n ** 13n;
  return 10n ** BigInt(route.decimals);
}

// A read can be retried after a network failure. No signing, sending or
// solver submission belongs in this loop.
async function until(read, waiting, seconds) {
  const end = Date.now() + seconds * 1000;
  let failures = 0;
  do {
    try {
      const result = await read();
      if (!waiting(result)) return result;
      failures = 0;
    } catch (error) {
      if (++failures === 3) throw error;
    }
    await delay(seconds > 300 ? 10_000 : 3_000);
  } while (Date.now() < end);
  throw new Error('Timed out while checking the original transfer.');
}

async function epochDelivery({ call }, recipient, route, status) {
  assert.ok(status.step === 'settled' && status.txId);
  const candidates = await until(() => call('notes', route.faucetId), notes => !notes.length, 120);
  assert.equal(candidates.length, 1);
  const [target] = candidates;
  assert.ok(target.amount >= status.output);
  const block = await verifySettlement(recipient, route, target, status.txId);
  return { ...status, settlement: status.txId, block, note: target.id, output: target.amount };
}

export async function recoverClaim(demo, recipient, route, before, delivery) {
  const { call, perform, connect, counts } = demo;
  const { note, output, settlement } = delivery;
  assert.ok(delivery.route === route.id && note && delivery.block && (settlement || delivery.step === 'delivered'));
  const original = { ...counts };
  const claim = await perform({ route, step: 'claim', note, output, settlement });
  const read = async () => {
    if (settlement) {
      const result = await call('payment', note);
      return { ...result, included: result.block };
    }
    const result = await call('status');
    assert.ok(result.source === delivery.source && result.note === note);
    return result;
  };
  await connect();
  const recovered = await until(read, result => ['pending', 'claiming', 'unknown'].includes(result.step), 180);
  assert.ok(recovered.step === 'claimed' && recovered.txId === claim.txId);
  await verifyClaim(recipient, route, delivery, recovered);
  await connect();
  const again = await read();
  assert.ok(again.step === 'claimed' && again.txId === claim.txId && again.included === recovered.included);
  await demo.verifyPanel({ ...again, source: delivery.source, settlement });
  const final = await call('balance', route.faucetId);
  const paysFees = route.faucetId === directArc.faucetId;
  assert.ok(final.settled);
  assert.equal(final.amount, before.amount + output - (paysFees ? claim.fee : 0n));
  assert.equal(final.feeBalance, before.feeBalance + (paysFees ? output : 0n) - claim.fee);
  assert.deepEqual(counts, { ...original, claims: original.claims + 1, submissions: original.submissions + 1,
    reloads: original.reloads + 2 });
  demo.complete(claim.txId);
  if (settlement) await call('archive', route.id);
  else await call('finish');
  return { delivered: delivery.block, claimed: recovered.included, output, fee: claim.fee };
}

export async function runTransfer(demo, sender, recipient, route) {
  const { call, perform, connect, counts } = demo;
  const original = { ...counts };
  assert.equal((await call('status')).step, 'empty');
  const amount = testAmount(route);
  const before = await call('review', { route: route.id, amount, save: true });
  const { fee, output } = before;
  assert.ok(before.settled && fee <= 400_000n && output > 0n);
  if (route.provider === 'epoch') assert.ok(output >= 950_000n);
  const check = () => call('status');
  const pending = status => status.step === 'pending';
  let status = before;
  if (before.step === 'approve') {
    const approval = await perform({ route, amount, fee, step: 'approve' });
    await connect();
    status = await until(check, pending, 180);
    assert.ok(status.route === route.id && status.approval === approval && !status.source);
  }
  assert.equal(status.step, 'deposit');
  const source = await perform({ route, amount, fee, output, step: 'deposit' });
  await connect();
  if (route.provider === 'agglayer') {
    // Both Sepolia assets may be in flight while Gateway proves the exits.
    // The demo lets a user set one aside and later resume the same deposit.
    await call('archive', route.id);
    await connect();
    await call('restore', route.id);
  }
  status = await until(check, pending, route.provider === 'agglayer' ? 2100 : 600);
  assert.ok(status.source === source && status.route === route.id && status.amount === amount && status.output === output);
  const deposited = await verifySource(route, sender, source);
  let delivery = status;
  if (route.provider === 'epoch') {
    assert.equal(status.step, 'allocate');
    // A lost response leaves the saved nonce as the only safe way forward.
    await perform({ route, amount, fee, step: 'allocate' }).catch(() => undefined);
    await connect();
    status = await until(check, pending, 900);
    assert.ok(status.source === source && status.output === output);
    delivery = await epochDelivery(demo, recipient, route, status);
  }
  const expected = before.step === 'approve' ? 2 : 1;
  assert.equal(counts.sourceSigns - original.sourceSigns, expected);
  assert.equal(counts.broadcasts - original.broadcasts, expected);
  const receipt = await recoverClaim(demo, recipient, route, before, delivery);
  return { deposited, ...receipt };
}
