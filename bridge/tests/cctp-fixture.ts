// Public dummy addresses and the captured hook digest from bridge-portal.
// All RPC, Iris, xReserve and inclusion data are local. No wallet access.
import assert from 'node:assert/strict';
import {
  custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodePacked, erc20Abi, getAddress,
  keccak256, pad, parseAbi, parseAbiParameters, toHex, zeroHash, type Address, type Hex,
} from 'viem';
import { cctpRoutes, createCctpProvider } from '../src/providers/cctp/provider.ts';
import type { FundingCall, FundingRecord, FundingServices, FundingSubmission } from '../src/core/types.ts';
import { approvalHash, arcFixture, depositHash, noteId, proof, recipient, sender as directSender, token } from './arc-fixture.ts';

export const sender = '0x1111111111111111111111111111111111111111';
const spender = '0x8745D906D67C346E5eb1aEEED38Eb87F34DF0C0A';
const messenger = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
const transmitter = '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275';
const executor = '0xEdC81040756AcCfF070c21D37b265b9D0b5Ba45e';
const handler = '0xD05E7D2E7d30b92c5F17d7d0fC575fce231F1A48';
const forwardHash = pad('0xbc03');
const nonce = pad('0x04');
const sourceEvent = parseAbi(['event MessageSent(bytes message)']);
const execution = parseAbi(['event Executed(bytes4 indexed transport,uint8 version,address indexed handler,address indexed token,uint256 amount,bytes32 nonce)']);
const deposit = parseAbi(['event DepositedToRemote(address indexed localToken,uint256 value,address indexed localDepositor,bytes32 indexed remoteRecipient,uint32 remoteDomain,bytes32 remoteToken,uint256 maxFee,bytes hookData)']);
const signature = 'depositForBurnWithHookAndFees(uint256,uint32,bytes32,address,bytes32,bytes,(bytes,address))';
const burn = parseAbi(['function depositForBurnWithHookAndFees(uint256,uint32,bytes32,address,bytes32,bytes,(bytes,address)) payable']);
const amount = 1_000_000n;
const fee = 75_000n;
export const total = amount + fee;
const iris = 'https://iris-api-sandbox.circle.com/v2';

export function fixture(index = 1) {
  const route = cctpRoutes[index];
  const input = { sender, recipient, amount, route: route.id };
  const chain = route.chain.id;
  const { state: arc } = arcFixture();
  const controller = new AbortController();
  const { signal } = controller;
  const calls: FundingCall[] = [];
  const { token: usdc, domain } = route;
  const state = {
    chain, arc, balance: amount + fee, fee, feeToken: usdc, allowance: 0n, executorPaused: false, handlerPaused: false, approveResult: true,
    block: 10, timestamp: 1_792_663_826,
    expiry: index === 0 ? { mode: 'BLOCK_NUMBER', expiresAtBlock: 800 } : { mode: 'TIMESTAMP', expiresAt: 1_792_663_946 },
    quote: {} as Record<string, unknown>, validation: {} as Record<string, unknown>, secondsRemaining: 120,
    approved: false, deposited: false, reverted: false, badCalldata: false, offline: false, indexed: false,
    executed: false, attested: false, matches: 1, forwardHash, sourceAmount: amount, attestedAmount: amount, arcBlock: pad('0x08'),
    transport: '0x00000001' as Hex, executorNonce: nonce, depositor: handler as Address, output: amount,
    payload: proof.payload.replace(directSender.slice(2), handler.slice(2).toLowerCase()),
    hook: '0x' as Hex, calls, validationCount: 0,
  };

  function message(attested: boolean) {
    return encodePacked(['uint32','uint32','uint32','bytes32','bytes32','bytes32','bytes32','uint32','uint32',
      'uint32','bytes32','bytes32','uint256','bytes32','uint256','uint256','uint256','bytes'],
    [1, domain, 26, attested ? nonce : zeroHash, pad(messenger), pad(messenger), pad(executor), 1000, attested ? 2000 : 0,
      1, pad(usdc), pad(executor), attested ? state.attestedAmount : state.sourceAmount, pad(spender), 0n, 0n, attested ? 500n : 0n, state.hook]);
  }

  function arcReceipt() {
    const common = { transactionHash: forwardHash, blockNumber: '0x88', blockHash: pad('0x08') };
    return { ...common, blockHash: state.arcBlock, status: '0x1', logs: [
      { ...common, address: executor, topics: encodeEventTopics({ abi: execution, eventName: 'Executed',
        args: { transport: state.transport, handler, token } }),
        data: encodeAbiParameters(parseAbiParameters('uint8,uint256,bytes32'), [1, amount, state.executorNonce]) },
      { ...common, address: arc.logs[0].address, topics: encodeEventTopics({ abi: deposit, eventName: 'DepositedToRemote',
        args: { localToken: token, localDepositor: state.depositor, remoteRecipient: pad(recipient + '00' as Hex) } }),
        data: encodeAbiParameters(parseAbiParameters('uint256,uint32,bytes32,uint256,bytes'), [state.output, 10007, arc.remote, 0n, '0x']) },
    ] };
  }

  const services: FundingServices = {
    transport: network => custom({ async request({ method, params = [] }: { method: string; params?: unknown[] }) {
      const [arg] = params;
      const isArc = network.id === 5042002;
      if (method === 'eth_chainId') return toHex(isArc ? arc.chain : state.chain);
      const number = toHex(state.block + Number(state.approved));
      if (method === 'eth_blockNumber') return number;
      if (method === 'eth_getBlockByNumber') return { number, timestamp: toHex(state.timestamp), transactions: [] };
      if (method === 'eth_call') {
        const { data, to } = arg as { data: Hex; to: Address };
        if (isArc) {
          switch (data.slice(0, 10)) {
            case '0xf54a69c3': return pad(toHex(arc.registered));
            case '0xb3467549': return arc.remote;
            case '0x5c975abb': {
              const target = getAddress(to);
              assert.ok(target === executor || target === handler);
              return pad(toHex(target === executor ? state.executorPaused : state.handlerPaused));
            }
          }
        } else {
          switch (data.slice(0, 10)) {
            case '0x70a08231': return pad(toHex(state.balance));
            case '0xdd62ed3e': return pad(toHex(state.allowance));
            case '0x095ea7b3': return pad(toHex(state.approveResult));
          }
          assert.equal(getAddress(to), spender);
          if (data.startsWith(keccak256(toHex('getFee(bytes)')).slice(0, 10))) {
            return encodeAbiParameters(parseAbiParameters('uint256,address'), [state.fee, state.feeToken]);
          }
          assert.equal(data.slice(0, 10), keccak256(toHex(signature)).slice(0, 10));
          return '0x';
        }
      }
      if (method === 'eth_getTransactionReceipt' && isArc) {
        assert.equal(arg, forwardHash);
        return state.executed ? arcReceipt() : null;
      }
      if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
        const approval = arg === approvalHash;
        if (approval ? !state.approved : arg !== depositHash || !state.deposited) return null;
        const to = approval ? usdc : spender;
        const common = { from: sender, to, blockNumber: approval ? '0xb' : '0xc', blockHash: pad('0xfe') };
        if (method === 'eth_getTransactionByHash') return { ...common, hash: arg, value: '0x0',
          input: state.badCalldata ? '0x12' : calls.find(c => c.to === to)?.data };
        return { ...common, transactionHash: arg, status: state.reverted ? '0x0' : '0x1', logs: approval ? [] : [
          { transactionHash: arg, blockNumber: common.blockNumber, blockHash: common.blockHash, address: transmitter, removed: false,
            topics: encodeEventTopics({ abi: sourceEvent, eventName: 'MessageSent' }),
            data: encodeAbiParameters(parseAbiParameters('bytes'), [message(false)]) },
        ] };
      }
      throw new Error('Unexpected request ' + method);
    } }, { retryCount: 0 }),
    async fetch(url, init) {
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.cache, 'no-store');
      if (state.offline) return new Response('private information', { status: 503 });
      if (url === iris + '/quote/burn/usdc/' + domain + '/26') {
        const body = JSON.parse(String(init?.body));
        state.hook = body.requests[1].params.hookData;
        assert.equal(keccak256(state.hook), '0x780d923effae38d87027c83cee7b450d418adce40ff7cdbd70c7dd5b3d13d7b9');
        assert.deepEqual(body, { amount: String(amount), feeToken: usdc, requests: [{ type: 'PRE_FINALITY' },
          { type: 'FORWARD', params: { destinationCaller: pad(executor), hookData: state.hook } }] });
        return Response.json({ signedQuote: '0x1234', issuedAt: 1_792_663_778, expiry: state.expiry,
          burnAmount: String(amount), feeTotalAmount: String(fee), feeToken: usdc, ...state.quote });
      }
      if (url === iris + '/quote/validate/usdc/' + domain) {
        state.validationCount++;
        assert.deepEqual(JSON.parse(String(init?.body)), { abiSignature: signature,
          args: [String(amount), '26', pad(executor), usdc, pad(executor), state.hook, ['0x1234', sender]] });
        const expired = !state.secondsRemaining;
        return Response.json({ signedQuote: '0x1234', feeTotalAmount: String(fee), feeToken: usdc, nonce: '0',
          items: [{ type: 'FORWARD', argsMatch: true }, { type: 'PRE_FINALITY', argsMatch: true }],
          claimable: !expired, failedChecks: expired ? ['QUOTE_EXPIRED'] : [],
          expiry: { ...state.expiry, expired, secondsRemaining: state.secondsRemaining }, ...state.validation });
      }
      if (url === iris + '/messages/' + domain + '?transactionHash=' + depositHash) {
        if (!state.indexed) return new Response(null, { status: 404 });
        return Response.json({ messages: Array(state.matches).fill({ message: message(true), forwardTxHash: state.forwardHash }) });
      }
      assert.equal(url, 'https://xreserve-api-testnet.circle.com/v1/attestations?txHash=' + forwardHash);
      return Response.json({ attestations: state.attested ? [{ ...proof, payload: state.payload }] : [] });
    },
    async getNoteBlock(id) { assert.equal(id, noteId); return arc.block; },
  };

  const connect = () => createCctpProvider(services);
  let json = '';
  const load = () => connect().parse(JSON.parse(json), input);
  const quote = async () => {
    const t = await connect().quote(input, signal);
    json = JSON.stringify(t);
    return load();
  };
  const options: FundingSubmission = {
    signal,
    async prepareWallet(address, _signal, call) {
      assert.ok(Object.isFrozen(call));
      assert.equal(address, sender);
      assert.equal(call.chainId, chain);
      assert.equal(call.value, 0n);
    },
    async save(next, previous) {
      if (JSON.stringify(previous) !== json) throw new Error('stale record');
      json = JSON.stringify(next);
    },
    async send(call) {
      assert.ok(Object.isFrozen(call));
      calls.push(call);
      const approval = call.to === usdc;
      const stateRecord = load().state as Record<string, unknown>;
      assert.deepEqual(stateRecord[approval ? 'approval' : 'deposit'], { afterBlock: state.approved ? '11' : '10' });
      if (approval) {
        assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: call.data }).args, [spender, amount + fee]);
        return approvalHash;
      }
      assert.equal(call.to, spender);
      assert.deepEqual(decodeFunctionData({ abi: burn, data: call.data }).args,
        [amount, 26, pad(executor).toLowerCase(), usdc, pad(executor).toLowerCase(), state.hook, ['0x1234', sender]]);
      return depositHash;
    },
  };
  const check = (hash?: Hex) => connect().check(load(), signal, hash);
  const submit = (action: 'approve' | 'deposit', host = options, record: FundingRecord = load()) =>
    connect().submit(record, action, host);
  return { input, state, services, connect, quote, load, check, submit, options, controller };
}
