import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createPublicClient, createTestClient, erc20Abi, http, parseAbi, publicActions, walletActions } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { epochRoutes, fundingProvider } from '@gotty/bridge';
import { canonicalHash } from '../../dist/core/validation.js';
import { verifyEpochRefund } from './refund-receipts.mjs';

// Only the quote and the fork's upstream reads go to Testnet. No solver
// allocation, user key, existing node or user-supplied transport is accepted.
async function withFork(run) {
  const node = spawn('anvil', [
    '--host', '127.0.0.1', '--port', '0', '--accounts', '0', '--no-storage-caching',
    '--fork-url', sepolia.rpcUrls.default.http[0],
  ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 180_000 });
  const lines = createInterface({ input: node.stdout });
  node.once('error', () => lines.close());
  try {
    for await (const line of lines) {
      const match = /Listening on 127\.0\.0\.1:(\d+)/.exec(line);
      if (match) {
        const url = 'http://127.0.0.1:' + match[1];
        return await run(() => http(url, { retryCount: 0, fetchOptions: { redirect: 'error' } }));
      }
    }
    throw new Error('Anvil did not start.');
  } finally {
    lines.close();
    node.kill();
  }
}

async function exercise(transport) {
  const route = epochRoutes[0];
  const account = privateKeyToAccount(generatePrivateKey());
  const owner = { sender: account.address, recipient: '0x4e6fb40fd2f6a55140df2c42dfb5b7' };
  const amount = 10n ** 18n;
  const signal = AbortSignal.timeout(150_000);
  const chain = createTestClient({ account, chain: sepolia, mode: 'anvil', transport: transport(), cacheTime: 0 })
    .extend(publicActions).extend(walletActions);
  const balance = () => chain.readContract({ address: route.token, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });
  async function confirmed(hash) {
    const receipt = await chain.waitForTransactionReceipt({ hash: canonicalHash(hash), pollingInterval: 300, timeout: 30_000 });
    assert.equal(receipt.status, 'success');
  }
  async function advance(timestamp) {
    await chain.setNextBlockTimestamp({ timestamp });
    await chain.mine({ blocks: 1 });
  }
  assert.match(await chain.request({ method: 'web3_clientVersion' }), /^anvil\//);
  assert.equal(await chain.getChainId(), sepolia.id);
  assert.equal(route.symbol, 'USDC');
  await chain.setBalance({ address: account.address, value: 10n ** 18n });
  await confirmed(await chain.writeContract({ address: route.token, abi: parseAbi(['function mint(address,uint256)']),
    functionName: 'mint', args: [account.address, amount] }));
  assert.equal(await balance(), amount);

  const provider = () => fundingProvider(route.id, { transport });
  const quote = await (await provider()).quote({ route: route.id, ...owner, amount }, signal);
  let snapshot = JSON.stringify(quote);
  async function save(next, previous) {
    assert.equal(JSON.stringify(previous), snapshot);
    snapshot = JSON.stringify(next);
  }
  async function reload(expected, recoveredHash) {
    const client = await provider();
    const saved = client.parse(JSON.parse(snapshot), owner);
    const status = await client.check(saved, signal, recoveredHash);
    assert.equal(status.step, expected);
    await save(status.transfer, saved);
    return { client, transfer: status.transfer };
  }

  const actions = [];
  let refundHash;
  async function submit(action) {
    const { client, transfer } = await reload(action);
    const lost = new Error('Simulated lost wallet reply');
    const result = client.submit(transfer, action, {
      signal, save,
      async prepareWallet(sender, _, call) {
        assert.equal(sender, account.address);
        assert.equal(call.chainId, sepolia.id);
        assert.equal(call.from, sender);
        assert.equal(call.value, 0n);
      },
      async send(call) {
        assert.ok(!actions.includes(action));
        assert.ok(JSON.parse(snapshot).state[action]?.afterBlock);
        actions.push(action);
        const hash = await chain.sendTransaction({ to: call.to, data: call.data, value: call.value });
        await confirmed(hash);
        if (action !== 'withdraw') return hash;
        refundHash = hash;
        throw lost;
      },
    });
    if (action === 'withdraw') await assert.rejects(result, error => error === lost);
    else await result;
  }

  await submit('approve');
  await submit('deposit');
  assert.equal(await balance(), 0n);
  await reload('allocate');
  await advance(BigInt(quote.state.expires));
  await submit('recover');
  const readyAt = (await chain.getBlock()).timestamp + 65n * 60n;
  await reload('pending');
  await advance(readyAt - 1n);
  await reload('pending');
  await advance(readyAt);
  await submit('withdraw');
  await reload('pending');
  await reload('pending', refundHash);
  const { transfer } = await reload('refunded');
  assert.equal(canonicalHash(transfer.state.withdraw.hash), canonicalHash(refundHash));
  assert.equal(await balance(), amount);
  assert.deepEqual(actions, ['approve', 'deposit', 'recover', 'withdraw']);
  await verifyEpochRefund(chain, [transfer.state.deposit.hash, transfer.state.recover.hash, refundHash]);
}

const args = process.argv.slice(2);
if (!args.length) {
  try {
    await withFork(exercise);
    console.log('Sepolia fork verified expiry, withdrawal delay and one full refund after a lost reply.');
  } catch {
    // A raw RPC error may include a signed transaction.
    console.error('Fork check failed. Check Foundry Anvil, Sepolia RPC and the Epoch Testnet quote service.');
    process.exitCode = 1;
  }
} else if (args[0] === '--verify' && args.length === 4) {
  try {
    const chain = createPublicClient({ chain: sepolia, transport: http('https://ethereum-sepolia-rpc.publicnode.com') });
    const blocks = await verifyEpochRefund(chain, args.slice(1));
    console.log('Verified Sepolia deposit, withdrawal delay and full refund in blocks ' + blocks.join(', ') + '.');
  } catch {
    console.error('Could not verify the Sepolia refund. Check the three hashes in order and historical RPC availability.');
    process.exitCode = 1;
  }
} else {
  console.error('Usage: npm run check:epoch-refund [-- --verify DEPOSIT_HASH RECOVERY_HASH REFUND_HASH]');
  process.exitCode = 1;
}
