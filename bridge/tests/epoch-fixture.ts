import assert from 'node:assert/strict';
import {
  custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, pad, parseAbi, toHex,
  type Address, type Hex,
} from 'viem';
import { createEpochProvider, epochRoutes } from '../src/providers/epoch/provider.ts';
import type { FundingAction, FundingCall, FundingRecord, FundingServices, FundingSubmission } from '../src/core/types.ts';

export const sender = '0x1111111111111111111111111111111111111111';
export const recipient = '0x4e6fb40fd2f6a55140df2c42dfb5b7';
export const amount = 10n ** 18n;
export const compact = '0x00000000000000171ede64904551eeDF3C6C9788';
export const arbiter = '0x2F5eA866716A04e91a55099620F2e1B423eC7011';
export const signal = new AbortController().signal;
const abi = parseAbi([
  'event CompactRegistered(address indexed sponsor, bytes32 claimHash, bytes32 typehash)',
  'function getForcedWithdrawalStatus(address account, uint256 id)',
  'function balanceOf(address owner, uint256 id)',
  'function isRegistered(address sponsor, bytes32 claimHash, bytes32 typehash)',
  'function depositERC20AndRegister(address token, bytes12 lockTag, uint256 amount, bytes32 claimHash, bytes32 typehash)',
  'function enableForcedWithdrawal(uint256 id)',
  'function disableForcedWithdrawal(uint256 id)',
  'function forcedWithdrawal(uint256 id, address recipient, uint256 amount)',
]);

// The lock tag for the pinned Sepolia allocator, independently of the adapter.
export const tag = '0x40085401a3b2bf14a8a2bdf9';
export const word = (n: number | bigint) => pad(toHex(n));
type Log = { address: Address; topics: unknown[]; data: Hex; blockHash?: Hex };
type Tx = { call: FundingCall; logs: Log[]; hash: Hex; block: number; success: boolean };

export function fixture(route = epochRoutes[0]) {
  const { token, faucetId } = route;
  const id = BigInt(tag + token.slice(2));
  const owner = { sender, recipient };
  const input = { ...owner, amount, route: route.id };
  const health = {
    status: 'healthy', allocatorAddresses: { 11155111: '0xa46827635A7d329608085401a3b2Bf14a8a2bDF9' },
    arbiterAddresses: { 11155111: arbiter }, compactAddresses: { 11155111: compact },
    compactLockResetPeriod: 4, compactLockScope: 0, compactExpirySeconds: 660, compactExpiryBufferSeconds: 600,
    midenVirtualChainId: 999999999, midenTestnetVirtualChainId: 999999999, midenMainnetVirtualChainId: 999999999,
    midenRecallBufferBlocks: 1000,
  };
  const endpoint = (name: string, value: string, decimals: number) => ({
    name, token: { amount: value, decimals, contractAddress: { Miden: name } },
  });
  const quote = {
    success: true, resourceLockRequired: true, transactions: [],
    path: [[[[{ name: 'Miden', chain: { chainId: 999999999 } }], [{ name: 'FillerSwapAndBridge' }],
      [endpoint(token.toLowerCase(), String(amount), 18), endpoint(faucetId, '991855', 6)], [{ name: 'calldata' }]]]],
  };
  const txs: Tx[] = [];
  const requests: { endpoint: string; body: Record<string, unknown> }[] = [];
  const state = {
    health, quote, nonce: '0x42', chain: 11155111, block: 100, timestamp: Math.floor(Date.now() / 1000),
    allowance: 0n, balance: amount, lock: 0n, withdrawal: 0, readyAt: 0, registered: true, simulation: true,
    offline: false, loseAllocation: false, scan: true, rows: [] as unknown[], txs, requests, calls: [] as FundingCall[],
  };
  const transport = custom({ async request({ method, params = [] }: { method: string; params?: unknown[] }) {
    const [arg] = params;
    const tx = txs.find(entry => entry.hash === arg);
    switch (method) {
      case 'eth_chainId': return toHex(state.chain);
      case 'eth_blockNumber': return toHex(state.block);
      case 'eth_getBlockByNumber': return { number: toHex(state.block), timestamp: toHex(state.timestamp), transactions: [] };
      case 'eth_call': {
        const { data, to } = arg as { data: Hex; to: Address };
        if (to.toLowerCase() === token.toLowerCase()) {
          const erc20 = decodeFunctionData({ abi: erc20Abi, data });
          if (erc20.functionName === 'allowance') return word(state.allowance);
          if (erc20.functionName === 'balanceOf') return word(state.balance);
          if (erc20.functionName === 'approve') return word(Number(state.simulation));
        }
        assert.equal(to.toLowerCase(), compact.toLowerCase());
        const call = decodeFunctionData({ abi, data });
        switch (call.functionName) {
          case 'balanceOf': assert.deepEqual(call.args, [sender, id]); return word(state.lock);
          case 'getForcedWithdrawalStatus': return word(state.withdrawal) + word(state.readyAt).slice(2);
          case 'isRegistered': return word(Number(state.registered));
          case 'depositERC20AndRegister': return word(state.simulation ? id : 0n);
          case 'enableForcedWithdrawal': return word(state.timestamp + 3900);
          case 'disableForcedWithdrawal': return word(Number(state.simulation));
          case 'forcedWithdrawal': return word(1);
        }
        break;
      }
      case 'eth_getTransactionReceipt':
        return tx && tx.block <= state.block ? {
          transactionHash: arg, to: tx.call.to, from: sender, blockNumber: toHex(tx.block), blockHash: word(tx.block),
          status: tx.success ? '0x1' : '0x0', logs: tx.logs.map(log => ({
            blockHash: word(tx.block), ...log, transactionHash: arg, blockNumber: toHex(tx.block),
          })),
        } : null;
      case 'eth_getTransactionByHash': return tx && {
        hash: arg, to: tx.call.to, from: sender, input: tx.call.data, value: toHex(tx.call.value), blockNumber: toHex(tx.block), blockHash: word(tx.block),
      };
      case 'eth_getLogs': return state.scan ? txs.flatMap(t => t.logs.map(log => ({ ...log,
        blockNumber: toHex(t.block), transactionHash: t.hash }))) : [];
    }
    throw new Error('Unexpected request ' + method);
  } }, { retryCount: 0 });

  const services: FundingServices = { transport: () => transport, async fetch(url, init) {
    const { origin, pathname } = new URL(String(url));
    assert.equal(origin, 'https://testnet-dev.epochprotocol.xyz');
    requests.push({ endpoint: pathname, body: JSON.parse(String(init?.body ?? '{}')) });
    if (state.offline) throw new Error('Provider detail');
    if (pathname === '/health') return Response.json(health);
    if (pathname === '/suggested-nonce/11155111/' + sender) return Response.json({ nonce: state.nonce });
    if (pathname === '/checkIfDepositNeeded') return Response.json(state.quote);
    if (pathname === '/intentStatus/' + sender + '/66') return Response.json(state.rows);
    if (pathname === '/compact') {
      if (state.loseAllocation) throw new Error('Lost response');
      return Response.json({ success: true });
    }
    throw new Error('Unexpected API request');
  } };

  const connect = () => createEpochProvider(services);
  let json = '';
  const load = () => connect().parse(JSON.parse(json), owner);
  const options: FundingSubmission = {
    signal,
    async prepareWallet(address, _, call) {
      assert.ok(Object.isFrozen(call));
      assert.equal(address, sender);
      assert.equal(call.chainId, 11155111);
      assert.equal(call.value, 0n);
    },
    async save(next, previous) {
      assert.equal(JSON.stringify(previous), json, 'conflicting checkpoint');
      json = JSON.stringify(next);
    },
    async send(call) {
      assert.ok(Object.isFrozen(call));
      const hash = word(txs.length + 1);
      const logs: Log[] = [];
      state.calls.push(call);
      if (call.to === compact) {
        const decoded = decodeFunctionData({ abi, data: call.data });
        if (decoded.functionName === 'depositERC20AndRegister') {
          const [asset, lockTag, value, claimHash, typehash] = decoded.args;
          assert.equal(asset.toLowerCase(), token.toLowerCase());
          assert.equal(lockTag, tag);
          assert.equal(value, amount);
          logs.push({ address: compact, topics: encodeEventTopics({ abi, eventName: 'CompactRegistered', args: { sponsor: sender } }),
            data: encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [claimHash, typehash]) });
        } else if (decoded.functionName === 'enableForcedWithdrawal' || decoded.functionName === 'disableForcedWithdrawal') {
          assert.deepEqual(decoded.args, [id]);
        } else if (decoded.functionName === 'forcedWithdrawal') {
          assert.deepEqual(decoded.args, [id, sender, amount]);
          logs.push({ address: token, topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: compact, to: sender } }),
            data: word(amount) });
        } else assert.fail();
      } else {
        const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
        assert.equal(decoded.functionName, 'approve');
        assert.deepEqual(decoded.args, [compact, state.allowance ? 0n : amount]);
      }
      txs.push({ call: { ...call }, hash, block: state.block + 1, logs, success: true });
      return hash;
    },
  };
  return {
    connect, load, state, services, options, input,
    async begin() { const draft = await connect().quote(input, signal); json = JSON.stringify(draft); return draft; },
    check: (hash?: Hex) => connect().check(load(), signal, hash),
    submit: (action: FundingAction, opts?: Partial<FundingSubmission>, record?: FundingRecord) =>
      connect().submit(record ?? load(), action, { ...options, ...opts }),
  };
}
