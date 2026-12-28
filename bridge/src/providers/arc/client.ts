import {
  createPublicClient, decodeFunctionResult, erc20Abi, http, isAddressEqual, parseEventLogs,
  type Address, type Hex, type TransactionReceipt, type Transport,
} from 'viem';
import {
  arcCall, arcRoute, embeddedId, parseArcTransfer, xReserveAbi,
  type ArcCall, type ArcStep, type ArcTransfer,
} from './terms.ts';
import { arcTestnet } from '../../chains.ts';
import { BridgeError } from '../../core/errors.ts';
import { canonicalHash, isTransactionHash } from '../../core/validation.ts';
import { logsAt, sourceReceipt } from '../../core/source-receipt.ts';
import { captureSubmission, dispatchPrepared } from '../../core/dispatch.ts';
import { captureFetch } from '../../core/services.ts';
import { arcNoteId, fetchAttestation, readNonce } from './attestation.ts';
import { verifyArcIssuer } from './issuer.ts';
import { readNoteBlock } from '../../miden/note-inclusion.ts';
import { validateRecipient } from '../../miden/recipient.ts';

export type ArcStatus = { transfer: ArcTransfer } & (
  | { step: ArcStep | 'approving' | 'checkingAllowance' | 'depositing' | 'attesting' }
  | { step: 'expired' }
  | { step: 'reverted'; action: ArcStep }
  | { step: 'delivering'; noteId: Hex }
  | { step: 'delivered'; noteId: Hex; block: number }
);

export interface ArcServices {
  discoverArcDeposits?: boolean;
  transport?: Transport;
  fetch?: typeof fetch;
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
    logs: logsAt(receipt, xReserve) });
  if (events.length !== 1) return false;
  const { args } = events[0];
  return args.remoteDomain === midenDomain && args.value === BigInt(transfer.amount) && args.maxFee === 0n &&
    args.hookData === '0x' && isAddressEqual(args.localDepositor, transfer.sender) && isAddressEqual(args.localToken, usdc) &&
    args.remoteToken === embeddedId(faucetId) && args.remoteRecipient === embeddedId(transfer.recipient);
}

export function createArcBridge(services: ArcServices = {}) {
  const client = createPublicClient({ chain: arcTestnet, transport: services.transport ?? http(undefined, { retryCount: 0 }) });
  const discover = services.discoverArcDeposits !== false;
  const request = captureFetch(services);
  const attestation = services.getAttestation?.bind(services) ?? ((hash, signal) => fetchAttestation(hash, signal, request));
  const url = services.midenRpcUrl ?? 'https://rpc.testnet.miden.io';
  const noteBlock = services.getNoteBlock?.bind(services) ?? ((id: Hex, signal: AbortSignal) => readNoteBlock(id, url, signal));

  async function allowance(sender: Address) {
    return client.readContract({ address: usdc, abi: erc20Abi, functionName: 'allowance', args: [sender, xReserve] });
  }

  async function preflight(transfer: ArcTransfer) {
    const [balance] = await Promise.all([
      client.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [transfer.sender] }),
      verifyArcIssuer(client),
    ]);
    if (balance <= BigInt(transfer.amount)) throw new BridgeError('Keep some USDC on Arc Testnet to pay gas. Try a smaller amount.');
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
    if (recoveredHash !== undefined && (!isTransactionHash(recoveredHash) || !attempt)) throw new BridgeError('Enter the missing Arc transaction hash.');
    if (!attempt) return { transfer, step: await allowance(transfer.sender) >= amount ? 'deposit' : 'approve' };
    const after = BigInt(attempt.afterBlock);
    const receipt = await sourceReceipt(client, 'Arc', { ...arcCall(transfer, action), value: 0n },
      after, attempt.hash, recoveredHash, action === 'deposit' && discover
        ? () => findDeposit(transfer, after) : undefined);
    if (!receipt) {
      if (action === 'approve' && !attempt.hash && await allowance(transfer.sender) >= amount) return { step: 'deposit', transfer };
      return { step: action === 'deposit' ? 'depositing' : 'approving', transfer };
    }
    const hash = receipt.transactionHash;
    const updated = hash.toLowerCase() !== attempt.hash?.toLowerCase();
    if (updated) {
      transfer = parseArcTransfer({ ...transfer, [action === 'approve' ? 'approval' : 'deposit']: { ...attempt, hash } }, transfer);
    }
    if (receipt.status === 'reverted') return { step: 'reverted', action, transfer };
    if (action === 'approve') {
      // Let the host persist the verified hash before another RPC can fail.
      if (updated) return { step: 'checkingAllowance', transfer };
      if (await allowance(transfer.sender) < amount) return { step: 'expired', transfer };
      return { step: 'deposit', transfer };
    }
    if (!matchesDeposit(receipt, transfer)) throw new BridgeError('The xReserve event does not match this deposit.');
    // Let the host persist a recovered hash before depending on Circle or Miden.
    if (updated) return { step: 'attesting', transfer };
    signal.throwIfAborted();
    const nonce = readNonce(await attestation(canonicalHash(hash), signal), transfer);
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
    const submission = captureSubmission(options);
    const { signal, prepareWallet } = submission;
    const { transfer, step: required } = await check(saved, signal);
    if ((step !== 'approve' && step !== 'deposit') || step !== required) throw new BridgeError('Check this transfer before continuing.');
    await validateRecipient(transfer.recipient);
    signal.throwIfAborted();
    await preflight(transfer);
    signal.throwIfAborted();
    const call = arcCall(transfer, step);
    await prepareWallet(transfer.sender, signal, call);
    signal.throwIfAborted();
    const afterBlock = String(await client.getBlockNumber({ cacheTime: 0 }));
    const { data } = await client.call({ account: call.from, to: call.to, data: call.data });
    if (step === 'approve' && (!data || !decodeFunctionResult({ abi: erc20Abi, functionName: 'approve', data }))) {
      throw new BridgeError('Arc refused the USDC approval.');
    }
    const recheck = async () => {
      const [chain, available] = await Promise.all([client.getChainId(), allowance(transfer.sender), preflight(transfer)]);
      if (chain !== arcTestnet.id) throw new BridgeError('Expected Arc Testnet.');
      if ((available >= BigInt(transfer.amount)) !== (step === 'deposit')) {
        throw new BridgeError('The USDC allowance changed. Check this transfer again.');
      }
    };
    await recheck();
    const key = step === 'approve' ? 'approval' : 'deposit';
    return dispatchPrepared(transfer, call, { ...submission, recheck }, hash => parseArcTransfer({
      ...transfer, [key]: { afterBlock, ...(hash && { hash }) },
    }, transfer));
  }

  return { check, submit };
}
