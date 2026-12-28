import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createPublicClient, erc20Abi, http, isAddress, isHash } from 'viem';
import { arcRoute, directArc } from '@gotty/bridge';
import { attachSession } from '../../bridge/scripts/live/session.mjs';
import { runTransfer } from '../../bridge/scripts/live/transfer.mjs';
import { verifySource } from '../../bridge/scripts/live/verify.mjs';

const amount = 500_000n;
const gasBudget = 50_000n * 10n ** 12n;
const steps = ['approve', 'deposit', 'claim'];

// Lives outside the page, so reloads cannot reset consent or fee limits.
export function arcAudit() {
  let active, gas = 0n, cursor = 0;
  const hashes = {};
  const counts = { identitySignatures: 0, identityMfa: 0, sourceMfa: 0, claimMfa: 0 };
  return {
    counts, hashes, claimFeeLimit: 1_000n,
    begin(action) {
      assert.ok(!active && action.route === directArc && steps[cursor] === action.step);
      if (action.step !== 'claim') assert.ok(action.amount === amount && action.fee === 0n);
      if (action.step !== 'approve') assert.equal(action.output, amount);
      active = { step: action.step };
      cursor++;
    },
    checkTerms(action) {
      assert.ok(active && action.step === active.step && active.step !== 'claim' && !active.checked);
      active.checked = true;
    },
    checkGas(fee) {
      assert.ok(active?.checked && !active.gas && typeof fee === 'bigint' && fee > 0n && gas + fee <= gasBudget);
      gas += fee;
      active.gas = true;
    },
    checkHash(step, hash) {
      assert.ok(active?.gas && active.step === step && isHash(hash) && !hashes[step]);
      hashes[step] = hash;
      counts.sourceMfa++;
    },
    signed(spending, verified) {
      if (spending) {
        assert.ok(active?.step === 'claim' && verified && !counts.claimMfa);
        counts.claimMfa++;
      } else {
        counts.identitySignatures++;
        if (verified) counts.identityMfa++;
      }
    },
    end() { active = undefined; },
  };
}

async function waitForArc(client, address) {
  assert.equal(await client.getChainId(), 5042002);
  assert.equal(await client.getTransactionCount({ address, blockTag: 'pending' }), 0);
  console.log('Fund this disposable Arc Testnet address only', address);
  const deadline = Date.now() + 20 * 60_000;
  do {
    if (await client.getBalance({ address }) >= amount * 10n ** 12n + gasBudget) return;
    await delay(5_000);
  } while (Date.now() < deadline);
  throw new Error('No test funds.');
}

async function verifyArc(client, address, hashes) {
  const approved = await verifySource(directArc, address, hashes.approve);
  const receipts = await Promise.all([hashes.approve, hashes.deposit].map(hash => client.getTransactionReceipt({ hash })));
  const gas = receipts.reduce((sum, tx) => sum + tx.gasUsed * tx.effectiveGasPrice, 0n);
  assert.ok(gas <= gasBudget && approved < receipts[1].blockNumber);
  assert.equal(await client.getTransactionCount({ address, blockTag: 'pending' }), 2);
  assert.equal(await client.readContract({ address: directArc.token, abi: erc20Abi, functionName: 'allowance',
    args: [address, arcRoute.xReserve] }), 0n);
  return { approved, gas };
}

export async function testArc({ page, origin, environmentId, otp }) {
  const audit = arcAudit();
  const client = createPublicClient({ chain: directArc.chain, transport: http() });
  let stage = 'sandbox login';
  let demo;
  try {
    const owner = await page.evaluate(async code => {
      try { return await window.startWallet(code); }
      catch { return { failure: window.phase ?? 'sandbox login' }; }
    }, otp);
    if (owner.failure) { stage = owner.failure; throw new Error(); }
    assert.ok(owner.id && isAddress(owner.address));
    console.log('Signed in again with a fresh authenticator and selected one embedded wallet.');
    const { address } = owner;
    stage = 'opening the embedded Miden account';
    const bind = (name, fn) => page.exposeBinding(name, ({ frame }, ...args) => {
      assert.ok(frame === page.mainFrame() && frame.url() === origin);
      return fn(...args);
    });
    await bind('testSigned', audit.signed);
    await bind('testGas', audit.checkGas);
    const embedded = {
      ...audit,
      begin(action) {
        audit.begin(action);
        stage = 'requesting ' + action.step + ' with signing MFA';
        console.log('Requesting', action.step, 'with signing MFA.');
      },
      checkHash(step, hash) {
        audit.checkHash(step, hash);
        console.log('Saved', step, 'hash before broadcast', hash);
      },
      async restore() {
        stage = 'restoring the original wallet and transfer after reload';
        await page.evaluate(input => window.restoreWallet(input), { environmentId, ...owner });
        console.log('Reloaded the original Dynamic wallet.');
      },
    };
    demo = await attachSession({ page, origin, account: { address }, embedded });
    const opened = await demo.connect();
    assert.ok(opened.settled && !opened.restored && !opened.feeBalance);
    // Prove the sandbox login and account survive a reload before funding it.
    const restored = await demo.connect();
    assert.ok(restored.settled && restored.restored && !restored.feeBalance);
    stage = 'waiting for Arc Testnet funds';
    await waitForArc(client, address);
    stage = 'checking the Arc quote';
    const result = await runTransfer(demo, address, opened.id, directArc);
    stage = 'checking public Arc receipts and final allowance';
    const arc = await verifyArc(client, address, audit.hashes);
    assert.deepEqual(demo.counts, { sourceSigns: 2, broadcasts: 2, claims: 1, submissions: 1, reloads: 5 });
    assert.ok(audit.counts.sourceMfa === 2 && audit.counts.claimMfa === 1);
    console.log('Live Dynamic Arc transfer verified.', { ...arc, ...result, loginMfa: 1, ...audit.counts, ...demo.counts });
  } catch {
    console.error('Stopped while', stage + '.', audit.counts, demo?.counts);
    throw new Error('Dynamic Arc check failed. No automatic resubmission.');
  } finally {
    await page.evaluate(() => window.closeWallet());
  }
}
