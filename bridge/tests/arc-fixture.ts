// Public wire format and archived mint vector from Miden's bridge-portal.
// No external requests or signing keys. The chain only advances when a test asks it to.
import { custom, encodeAbiParameters, encodeFunctionData, erc20Abi, encodeEventTopics, pad, parseAbi, toHex, type Address, type Hex } from 'viem';

export const sender = '0x898362f24c366fdf7bb164c40a9127cc9f5119b6';
export const recipient = '0x4e6fb40fd2f6a55140df2c42dfb5b7';
export const token = '0x3600000000000000000000000000000000000000';
export const reserve = '0x008888878f94C0d87defdf0B07f46B93C1934442';
export const issuer = '0x4cbdcaffe75f0a317482224dae6436';
export const noteId = '0xc8ee349db41b2d9296564360ec5d0f9f72654a4c8238b74dcf21861a7a4ef2a5';
export const approvalHash = pad('0x01');
export const depositHash = pad('0xab02');
const nonce = 'abab9dfff95292a7b7ff97b193c2f17ac361ca98e3b9f15fed8d508795fc4220';
const target = pad('0x4e6fb40fd2f6a55140df2c42dfb5b700');
const faucet = pad('0x4cbdcaffe75f0a317482224dae643600');
const payload = '0x5a2e0acd00000001' + 'f4240'.padStart(64, '0') + '00002717' +
  faucet.slice(2) + target.slice(2) + pad(token).slice(2) + pad(sender).slice(2) + '0'.repeat(64) + nonce + '00000000';
export const proof = { remoteDomain: 10007, attestation: '0x1234', payload };
const event = parseAbi(['event DepositedToRemote(address indexed localToken, uint256 value, address indexed localDepositor, bytes32 indexed remoteRecipient, uint32 remoteDomain, bytes32 remoteToken, uint256 maxFee, bytes hookData)']);
const log = {
  address: reserve, transactionHash: depositHash, blockNumber: '0xc', blockHash: pad('0x07'), removed: false,
  topics: encodeEventTopics({ abi: event, eventName: 'DepositedToRemote', args: { localToken: token, localDepositor: sender, remoteRecipient: target } }),
  data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes' }],
    [1_000_000n, 10007, faucet, 0n, '0x']),
};

export function arcFixture() {
  const state = {
    chain: 5042002, balance: 2_000_000n, registered: true, remote: faucet, approved: false, deposited: false,
    allowanceOffline: false, cap: 1_000_000n, spender: reserve as Address, originalVisible: true, replacementNonce: 7,
    reverted: false, logs: [log], input: encodeFunctionData({
      abi: parseAbi(['function depositToRemote(uint256,uint32,bytes32,address,uint256,bytes)']),
      functionName: 'depositToRemote', args: [1_000_000n, 10007, target, token, 0n, '0x'],
    }), attestations: [proof], block: 75 as number | undefined,
  };
  const transport = custom({ async request({ method, params = [] }: { method: string; params?: unknown[] }) {
    const [arg] = params;
    switch (method) {
      case 'eth_chainId': return toHex(state.chain);
      case 'eth_blockNumber': return state.deposited ? '0xc' : state.approved ? '0xb' : '0xa';
      case 'eth_call': {
        const { data } = arg as { data: Hex };
        switch (data.slice(0, 10)) {
          case '0xf54a69c3': return pad(toHex(state.registered));
          case '0xb3467549': return state.remote;
          case '0x70a08231': return pad(toHex(state.balance));
          case '0xdd62ed3e':
            if (state.allowanceOffline) throw new Error('Allowance unavailable');
            return pad(toHex(state.approved ? state.cap : 0n));
          case '0x095ea7b3': return pad('0x01');
          case '0xfaadb53b': return '0x';
        }
        break;
      }
      case 'eth_getTransactionReceipt': {
        const deposit = arg === depositHash;
        if (deposit ? !state.deposited : !state.approved || arg !== approvalHash) return null;
        return { transactionHash: arg, blockNumber: deposit ? '0xc' : '0xb', blockHash: pad('0x07'), status: state.reverted ? '0x0' : '0x1',
          from: sender, to: deposit ? reserve : token, logs: deposit ? state.logs : [] };
      }
      case 'eth_getLogs': return state.logs;
      case 'eth_getTransactionByHash': {
        if (arg === pad('0xfa') && !state.originalVisible) return null;
        if (arg === pad('0xfa')) return { hash: arg, from: sender, nonce: '0x7', blockNumber: null, input: state.input, to: reserve };
        return { hash: arg, nonce: toHex(state.replacementNonce), to: arg === depositHash ? reserve : token,
        from: sender, value: '0x0', input: arg === depositHash ? state.input :
          encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [state.spender, state.cap] }),
        blockHash: pad('0x07'), blockNumber: arg === depositHash ? '0xc' : '0xb' };
      }
    }
    throw new Error('Unexpected request ' + method);
  } }, { retryCount: 0 });
  const services = {
    transport,
    async getAttestation(hash: Hex) {
      if (hash !== depositHash) throw new Error('Unexpected deposit');
      return { attestations: state.attestations };
    },
    async getNoteBlock(id: Hex) {
      if (id !== noteId) throw new Error('Wrong P2ID note');
      return state.block;
    },
  };
  return { services, state };
}
