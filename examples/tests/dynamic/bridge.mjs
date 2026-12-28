// Use the real providers. Only network, Miden RPC and wallet responses are simulated.
import { createArcProvider, directArc, fundingProvider as real } from '../../../bridge/src/index.ts';
import { arcFixture } from '../../../bridge/tests/arc-fixture.ts';
import { custom, encodeAbiParameters, encodeEventTopics, pad, parseAbi, toHex, zeroAddress } from 'viem';
import { agglayerBridge, createAgglayerProvider } from '../../../bridge/src/providers/agglayer/provider.ts';
import { depositHash, noteId, sender } from '../../../bridge/tests/arc-fixture.ts';

export * from '../../../bridge/src/index.ts';

export async function fundingProvider(id, options) {
  if (window.testBridgeRpc) return real(id, {
    transport: chain => custom({ request: request => window.testBridgeRpc(chain.id, request) }, { retryCount: 0 }),
    async fetch(url, init) {
      const { status, body } = await window.testBridgeFetch(url, { ...init, signal: undefined });
      return new Response(body, { status });
    },
    getNoteBlock: id => window.testBridgeNote(id),
  });
  if (id.startsWith('agglayer:')) return createAgglayerProvider({
    transport: sepolia, async getHeight() { return 20; },
    async scan(_, from) {
      const block = sessionStorage.getItem('mintBlock');
      return block === null ? { from: from + 1 } : { from, noteId, block: Number(block) };
    },
  });
  if (id !== directArc.id) return real(id, { ...options, transport: sepolia, async fetch(url) {
    sessionStorage.service = new URL(url).hostname;
    return new Response(null, { status: 503 });
  } });
  const { services, state } = arcFixture();
  state.approved = Boolean(sessionStorage.approved);
  state.allowanceOffline = Boolean(window.allowanceOffline);
  state.deposited = Boolean(sessionStorage.deposited);
  state.input = sessionStorage.depositData;
  if (window.circlePending) state.attestations = [];
  return createArcProvider({
    discoverArcDeposits: options?.discoverArcDeposits,
    transport: () => services.transport, getNoteBlock: services.getNoteBlock,
    async fetch(input) {
      if (sessionStorage.circleOffline) throw new Error('Circle unavailable');
      return Response.json(await services.getAttestation(new URL(input).searchParams.get('txHash')));
    },
  });
}

const exit = parseAbi([
  'event BridgeEvent(uint8 leafType,uint32 originNetwork,address originAddress,uint32 destinationNetwork,address destinationAddress,uint256 amount,bytes metadata,uint32 depositCount)',
]);

function sepolia() {
  return custom({ async request({ method, params }) {
    const tx = JSON.parse(sessionStorage.ethTransfer ?? 'null');
    switch (method) {
      case 'eth_chainId': return toHex(11155111);
      case 'eth_blockNumber': return '0x1';
      case 'eth_getBalance': return toHex(2n * 10n ** 18n);
      case 'eth_estimateGas': return '0x40000';
      case 'eth_gasPrice': return '0x100';
      case 'eth_call': return params[0].data.startsWith('0x15064c96') ? pad('0x00') : '0x';
      case 'eth_getTransactionByHash': return { hash: depositHash, blockNumber: '0x2', blockHash: pad('0x07'), from: sender, to: tx.to, input: tx.data, value: tx.value };
      case 'eth_getTransactionReceipt': {
        if (!tx || params[0] !== depositHash) return null;
        const topics = encodeEventTopics({ abi: exit, eventName: 'BridgeEvent' });
        const data = encodeAbiParameters(exit[0].inputs,
          [0, 0, zeroAddress, 73, '0x000000004e6fb40fd2f6a55140df2c42dfb5b700', 10n ** 18n, '0x', 99]);
        return { transactionHash: depositHash, status: '0x1', from: sender, to: tx.to, blockNumber: '0x2', blockHash: pad('0x07'),
          logs: [{ transactionHash: depositHash, blockNumber: '0x2', blockHash: pad('0x07'),
            address: agglayerBridge, topics, data, removed: false }] };
      }
    }
    throw new Error('Unexpected request ' + method);
  } }, { retryCount: 0 });
}
