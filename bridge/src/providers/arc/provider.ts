import { arcTestnet } from '../../chains.ts';
import { arcRoute, parseArcTransfer, prepareArcDeposit, type ArcTransfer } from './terms.ts';
import { BridgeError } from '../../core/errors.ts';
import { captureSubmission } from '../../core/dispatch.ts';
import { captureServices } from '../../core/services.ts';
import { transferHashes } from '../../core/source-receipt.ts';
import { validateRecipient } from '../../miden/recipient.ts';
import { createArcBridge, type ArcStatus } from './client.ts';
import { directArc } from '../../catalog.ts';
import type { FundingOwner, FundingProvider, FundingRecord, FundingServices, ProviderStatus } from '../../core/types.ts';

function wrap({ route, sender, recipient, amount, ...state }: ArcTransfer): FundingRecord {
  return Object.freeze({ route, sender, recipient, amount, output: amount, state: Object.freeze(state) });
}

function unwrap(value: unknown, owner: FundingOwner) {
  const { route, sender, recipient, amount, output, state } = (value ?? {}) as FundingRecord;
  // Accept the original Arc-only record on an upgrade.
  if (state === undefined && output === undefined) return parseArcTransfer(value, owner);
  if (!state || typeof state !== 'object' || Array.isArray(state) || amount !== output) throw new BridgeError('Invalid Arc transfer.');
  return parseArcTransfer({ ...state, route, sender, recipient, amount }, owner);
}

const messages: Record<ArcStatus['step'], string> = {
  approve: 'Approve the exact amount of USDC for Circle xReserve. The deposit is a separate transaction.',
  approving: 'Waiting for the original USDC approval on Arc.',
  deposit: 'Your USDC allowance covers this deposit. Confirm it on Arc Testnet.',
  depositing: 'Checking the original deposit on Arc. Do not send another deposit.',
  attesting: 'Arc confirmed the deposit. Waiting for Circle’s attestation.',
  delivering: 'Circle attested the deposit. Waiting for the exact USDCx note on Miden.',
  delivered: 'Your USDCx note arrived. Review and claim it to make the funds spendable.',
  expired: 'The allowance is too low. Review the deposit amount again.',
  reverted: 'Arc reverted this transaction. No deposit was completed.',
};

export function createArcProvider(host: FundingServices = {}): FundingProvider {
  const services = captureServices(host);
  const bridge = createArcBridge({ ...services, transport: services.transport?.(arcTestnet) });
  return {
    routes: [directArc],
    parse: (value, owner) => wrap(unwrap(value, owner)),
    evidence(saved) {
      const { approval, deposit } = unwrap(saved, saved);
      return { depositAttempted: !!deposit, ...transferHashes(deposit?.hash, approval?.hash) };
    },
    async quote(input, signal) {
      signal.throwIfAborted();
      if (input.route !== directArc.id) throw new BridgeError('Select Arc Testnet.');
      const transfer = prepareArcDeposit(input);
      await validateRecipient(transfer.recipient);
      signal.throwIfAborted();
      return wrap(transfer);
    },
    async check(input, signal, recoveredHash): Promise<ProviderStatus> {
      const status = await bridge.check(unwrap(input, input), signal, recoveredHash);
      const { step, transfer } = status;
      const details = {
        transfer: wrap(transfer), message: step === 'depositing' && services.discoverArcDeposits === false && !transfer.deposit?.hash
          ? 'Another deposit could match this amount. Enter the original Arc hash from your wallet.' : messages[step],
        ...transferHashes(transfer.deposit?.hash, transfer.approval?.hash),
        recoverHash: step === 'approving' || step === 'depositing',
        details: [{ label: 'Circle fee limit', value: '0 USDC' }, { label: 'Circle xReserve contract', value: arcRoute.xReserve }],
      };
      if (step === 'delivered') return { ...details, step, noteId: status.noteId, block: status.block };
      return { ...details, step: step === 'approve' || step === 'deposit' || step === 'reverted' || step === 'expired' ? step : 'pending' };
    },
    async submit(input, action, options) {
      if (action !== 'approve' && action !== 'deposit') throw new BridgeError('Invalid Arc action.');
      const host = captureSubmission(options);
      return wrap(await bridge.submit(unwrap(input, input), action, {
        signal: host.signal,
        save: (next, previous) => host.save(wrap(next), wrap(previous)),
        prepareWallet: (sender, signal, call) => host.prepareWallet(sender, signal, { ...call, value: 0n }),
        send: (call, signal, recordHash) => host.send({ ...call, value: 0n }, signal, recordHash),
      }));
    },
  };
}
