import {
  createPublicClient, decodeFunctionResult, erc20Abi, http, isAddressEqual, parseEventLogs, TransactionReceiptNotFoundError,
  type Address, type Hex, type TransactionReceipt, type Transport,
} from 'viem';
import {
  arcCall, ArcRequestDeclined, arcRoute, arcTestnet, BridgeError, embeddedId, isHash, parseArcTransfer, xReserveAbi,
  type ArcCall, type ArcStep, type ArcTransfer,
} from './arc.ts';
import { arcNoteId, fetchAttestation, readNonce, readNoteBlock, validateRecipient } from './delivery.ts';

export {
  ArcRequestDeclined, arcRoute, arcTestnet, BridgeError, parseArcTransfer, prepareArcDeposit,
  type ArcCall, type ArcStep, type ArcTransfer,
} from './arc.ts';

export type ArcStatus = { transfer: ArcTransfer } & (
  | { step: ArcStep | 'approving' | 'depositing' | 'attesting' }
  | { step: 'reverted'; action: ArcStep }
  | { step: 'delivering'; noteId: Hex }
  | { step: 'delivered'; noteId: Hex; block: number }
);

export interface ArcServices {
  transport?: Transport;
  midenRpcUrl?: string;
  getAttestation?: (hash: Hex, signal: AbortSignal) => Promise<unknown>;
  getNoteBlock?: (noteId: Hex, signal: AbortSignal) => Promise<number | undefined>;
}

export interface ArcSubmission {
  signal: AbortSignal;
  /** Atomically compare with the previous record and durably replace it. Throw on a conflict. */
  save: (next: ArcTransfer, previous: ArcTransfer) => Promise<void>;
  /** Check selected account and chain. Network switching and step-up consent belong here. */
  prepareWallet: (sender: Address, signal: AbortSignal, call: ArcCall) => Promise<void>;
  /** Dispatch once. A local signer must await beforeBroadcast with its hash before sending signed bytes. */
  send: (call: ArcCall, signal: AbortSignal, beforeBroadcast: (hash: Hex) => Promise<void>) => Promise<Hex>;
}

const { xReserve, usdc, faucetId, midenDomain } = arcRoute;

function matchesDeposit(receipt: TransactionReceipt, transfer: ArcTransfer) {
  const events = parseEventLogs({ abi: xReserveAbi, eventName: 'DepositedToRemote', strict: true,
    logs: receipt.logs.filter(log => isAddressEqual(log.address, xReserve) && !log.removed) });
  if (events.length !== 1) return false;
  const { args } = events[0];
  return args.remoteDomain === midenDomain && args.value === BigInt(transfer.amount) && args.maxFee === 0n &&
    args.hookData === '0x' && isAddressEqual(args.localDepositor, transfer.sender) && isAddressEqual(args.localToken, usdc) &&
    args.remoteToken === embeddedId(faucetId) && args.remoteRecipient === embeddedId(transfer.recipient);
}

export function createArcBridge(services: ArcServices = {}) {
  const client = createPublicClient({ chain: arcTestnet, transport: services.transport ?? http(undefined, { retryCount: 0 }) });
  const attestation = services.getAttestation ?? fetchAttestation;
  const url = services.midenRpcUrl ?? 'https://rpc.testnet.miden.io';
  const noteBlock = services.getNoteBlock ?? ((id: Hex) => readNoteBlock(id, url));

  async function allowance(sender: Address) {
    return client.readContract({ address: usdc, abi: erc20Abi, functionName: 'allowance', args: [sender, xReserve] });
  }

  async function receiptFor(hash: Hex) {
    try { return await client.getTransactionReceipt({ hash }); }
    catch (error) { if (!(error instanceof TransactionReceiptNotFoundError)) throw error; }
  }

  // A browser wallet can broadcast before returning its hash. Look for an exact
  // event since the checkpoint. For older attempts the user can supply a hash.
  async function findDeposit(transfer: ArcTransfer, after: bigint) {
    const tip = await client.getBlockNumber({ cacheTime: 0 });
    if (tip <= after) return;
    const logs = await client.getLogs({ address: xReserve, event: xReserveAbi[3], strict: true,
      fromBlock: after + 1n, toBlock: tip > after + 1000n ? after + 1000n : tip, args: { localDepositor: transfer.sender, localToken: usdc,
        remoteRecipient: embeddedId(transfer.recipient) } });
    const matches = logs.filter(log => log.args.value === BigInt(transfer.amount) && log.args.remoteDomain === midenDomain);
    if (matches.length === 1) return matches[0].transactionHash;
  }

  async function inspect(transfer: ArcTransfer, signal: AbortSignal, recoveredHash?: Hex): Promise<ArcStatus> {
    signal.throwIfAborted();
    if (await client.getChainId() !== arcTestnet.id) throw new BridgeError('Expected Arc Testnet.');
    signal.throwIfAborted();
    const amount = BigInt(transfer.amount);
    const attempt = transfer.deposit ?? transfer.approval;
    const action = transfer.deposit ? 'deposit' : 'approve';
    if (recoveredHash !== undefined && (!isHash(recoveredHash) || !attempt || attempt.hash)) throw new BridgeError('Enter the missing Arc transaction hash.');
    if (!attempt) return { transfer, step: await allowance(transfer.sender) >= amount ? 'deposit' : 'approve' };
    const after = BigInt(attempt.afterBlock);
    // Providers can disable log scans. Keep the manual hash path available.
    const hash = attempt.hash ?? recoveredHash ?? (action === 'deposit' ? await findDeposit(transfer, after).catch(() => undefined) : undefined);
    const receipt = hash && await receiptFor(hash);
    if (!receipt || !hash) {
      if (recoveredHash) throw new BridgeError('No confirmed Arc transaction was found for this hash yet.');
      if (action === 'approve' && !attempt.hash && await allowance(transfer.sender) >= amount) return { step: 'deposit', transfer };
      return { step: action === 'deposit' ? 'depositing' : 'approving', transfer };
    }
    const call = arcCall(transfer, action);
    if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase() || receipt.blockNumber <= after ||
        !receipt.to || !isAddressEqual(receipt.to, call.to) || !isAddressEqual(receipt.from, transfer.sender)) {
      throw new BridgeError('The Arc receipt does not match the reviewed transfer.');
    }
    if (!attempt.hash) {
      const tx = await client.getTransaction({ hash });
      if (tx.input !== call.data || tx.value !== 0n || !tx.to || !isAddressEqual(tx.to, call.to) || !isAddressEqual(tx.from, call.from)) {
        throw new BridgeError('This transaction does not match the reviewed Arc call.');
      }
      transfer = parseArcTransfer({ ...transfer, [action === 'approve' ? 'approval' : 'deposit']: { ...attempt, hash } }, transfer);
    }
    if (receipt.status === 'reverted') return { step: 'reverted', action, transfer };
    if (receipt.status !== 'success') throw new BridgeError('Arc transaction status unavailable.');
    if (action === 'approve') {
      if (await allowance(transfer.sender) < amount) throw new BridgeError('Arc has not confirmed enough USDC allowance.');
      return { step: 'deposit', transfer };
    }
    if (!matchesDeposit(receipt, transfer)) throw new BridgeError('The xReserve event does not match this deposit.');
    // Let the host persist a recovered hash before depending on Circle or Miden.
    if (!attempt.hash) return { step: 'attesting', transfer };
    signal.throwIfAborted();
    const nonce = readNonce(await attestation(hash, signal), transfer);
    if (!nonce) return { step: 'attesting', transfer };
    const noteId = await arcNoteId(transfer, nonce);
    signal.throwIfAborted();
    const block = await noteBlock(noteId, signal);
    if (block === undefined) return { step: 'delivering', transfer, noteId };
    if (!Number.isSafeInteger(block) || block < 0 || block > 0xffffffff) throw new BridgeError('Invalid Miden inclusion block.');
    return { step: 'delivered', transfer, noteId, block };
  }

  /** Read only, even when called with a saved pre-prompt checkpoint. */
  async function check(saved: ArcTransfer, signal: AbortSignal, recoveredHash?: Hex) {
    const status = await inspect(parseArcTransfer(saved, saved), signal, recoveredHash);
    signal.throwIfAborted();
    return status;
  }

  /** Each invocation requires explicit consent for one specific action. */
  async function submit(saved: ArcTransfer, step: ArcStep, options: ArcSubmission): Promise<ArcTransfer> {
    const { signal, prepareWallet, send, save } = options;
    const { transfer, step: required } = await check(saved, signal);
    if ((step !== 'approve' && step !== 'deposit') || step !== required) throw new BridgeError('Check this transfer before continuing.');
    await validateRecipient(transfer.recipient);
    signal.throwIfAborted();
    const [registered, remote, balance] = await Promise.all([
      client.readContract({ address: xReserve, abi: xReserveAbi, functionName: 'isRemoteDomainRegistered', args: [midenDomain] }),
      client.readContract({ address: xReserve, abi: xReserveAbi, functionName: 'getRemoteToken', args: [midenDomain, usdc] }),
      client.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [transfer.sender] }),
    ]);
    if (!registered || remote !== embeddedId(faucetId)) throw new BridgeError('Arc does not confirm the Miden Testnet USDCx issuer.');
    if (balance <= BigInt(transfer.amount)) throw new BridgeError('Keep some USDC on Arc Testnet to pay gas. Try a smaller amount.');
    signal.throwIfAborted();
    const call = arcCall(transfer, step);
    await prepareWallet(transfer.sender, signal, call);
    signal.throwIfAborted();
    const afterBlock = String(await client.getBlockNumber({ cacheTime: 0 }));
    const { data } = await client.call({ account: call.from, to: call.to, data: call.data });
    if (step === 'approve' && (!data || !decodeFunctionResult({ abi: erc20Abi, functionName: 'approve', data }))) {
      throw new BridgeError('Arc refused the USDC approval.');
    }
    if ((await allowance(transfer.sender) >= BigInt(transfer.amount)) !== (step === 'deposit')) {
      throw new BridgeError('The USDC allowance changed. Check this transfer again.');
    }
    signal.throwIfAborted();
    const key = step === 'approve' ? 'approval' : 'deposit';
    const pending = parseArcTransfer({ ...transfer, [key]: { afterBlock } }, transfer);
    await save(pending, transfer);
    if (signal.aborted) {
      await save(transfer, pending);
      signal.throwIfAborted();
    }
    let submitted: ArcTransfer | undefined;
    async function recordHash(hash: Hex) {
      if (!isHash(hash)) throw new BridgeError('The wallet did not return a valid Arc transaction hash.');
      if (submitted) {
        if (submitted[key]?.hash !== hash) throw new BridgeError('The Arc transaction hash changed.');
        return;
      }
      const next = parseArcTransfer({ ...pending, [key]: { afterBlock, hash } }, transfer);
      await save(next, pending);
      submitted = next;
    }
    try {
      signal.throwIfAborted();
      const hash = await send(call, signal, recordHash);
      // A late wallet response still belongs to the original sender, even after logout.
      await recordHash(hash);
      signal.throwIfAborted();
      return submitted!;
    } catch (error) {
      if (!submitted && error instanceof ArcRequestDeclined) await save(transfer, pending);
      throw error;
    }
  }

  return { check, submit };
}
