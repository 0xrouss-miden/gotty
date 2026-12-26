import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createPublicClient, erc20Abi, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { directArc, fundingRoute, testnetRoutes } from '@gotty/bridge';
import { launch } from './session.mjs';
import { runTransfer, testAmount } from './transfer.mjs';

const { values, positionals } = parseArgs({ options: { funded: { type: 'boolean' } }, allowPositionals: true });
const selected = positionals.map(fundingRoute);
assert.equal(new Set(selected).size, selected.length, 'Choose each route once.');
if (values.funded) {
  assert.ok(selected.length && selected[0].faucetId === directArc.faucetId,
    'Choose a Circle route first so the new account can pay Miden claim fees.');
}

async function waitForFunds(route, address) {
  const { chain, token, provider } = route;
  const client = createPublicClient({ chain, transport: http() });
  assert.equal(await client.getChainId(), chain.id);
  const target = testAmount(route) + (route.id === directArc.id ? 50_000n : provider === 'xreserve' ? 400_000n : 0n);
  console.log(route.id, 'Waiting for', target, route.symbol, 'base units on', chain.name,
    route.id === directArc.id ? '(includes gas reserve)' : 'plus gas');
  for (let i = 0; i < 80; i++) {
    const gas = await client.getBalance({ address });
    if (gas > 0n && (!token ? gas > target : await client.readContract({
      address: token, abi: erc20Abi, functionName: 'balanceOf', args: [address],
    }) >= target)) return;
    await delay(15_000);
  }
  throw new Error('Funding timed out.');
}

async function preflight(demo, routes) {
  let reviewed = 0;
  for (const route of routes) {
    try {
      const result = await demo.call('review', { route: route.id, amount: testAmount(route), save: false });
      assert.ok(result.output > 0n && result.settled);
      console.log(route.id, result.step, 'output', result.output, 'source fee', result.fee);
      reviewed++;
    } catch (error) {
      if (route.provider !== 'epoch' || !error.message.includes('Epoch has no quote')) throw error;
      console.log(route.id, 'No live quote. Skipped.');
    }
  }
  await demo.connect();
  assert.ok(reviewed && (await demo.call('status')).step === 'empty');
  assert.deepEqual(demo.counts, { sourceSigns: 0, broadcasts: 0, claims: 0, submissions: 0, reloads: 1 });
}

// Deliberately no way to supply an existing key or browser profile.
const account = privateKeyToAccount(generatePrivateKey());
let demo;
let phase = 'opening a disposable Miden Testnet account';
try {
  demo = await launch(account);
  const opened = await demo.connect();
  assert.ok(opened.settled && !opened.restored && !opened.feeBalance);
  if (!values.funded) {
    phase = 'checking live quotes and reconnecting';
    await preflight(demo, selected.length ? selected : testnetRoutes);
  } else {
    console.log('Disposable address for Testnet funds only', account.address);
    for (const route of selected) {
      phase = 'waiting for Testnet funds for ' + route.id;
      await waitForFunds(route, account.address);
      phase = 'testing ' + route.id;
      const result = await runTransfer(demo, account.address, opened.id, route);
      console.log(route.id, 'recovered and verified', result);
    }
  }
} catch {
  // Provider exceptions can contain signed data, wallet handles or quote bodies.
  console.error('Test stopped while', phase + '. No automatic resubmission.');
  process.exitCode = 1;
} finally {
  if (demo) {
    console.log('Disposable wallet checks', demo.counts);
    await demo.close();
  }
}
