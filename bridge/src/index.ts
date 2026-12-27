export * from './arc-client.ts';
export type * from './funding.ts';
export { testnetRoutes, fundingRoute, directArc, agglayerRoutes, cctpRoutes, epochRoutes } from './catalog.ts';

import { arcRoute, arcTestnet, BridgeError, parseArcTransfer, prepareArcDeposit, type ArcTransfer } from './arc.ts';
import { createArcBridge, type ArcStatus } from './arc-client.ts';
import { directArc, fundingRoute } from './catalog.ts';
import type { FundingOwner, FundingProvider, FundingRecord, FundingServices, ProviderStatus } from './funding.ts';

function wrap({ route, sender, recipient, amount, ...state }: ArcTransfer): FundingRecord {
  return { route, sender, recipient, amount, output: amount, state };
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

export function createArcProvider(services: FundingServices = {}): FundingProvider {
  const bridge = createArcBridge({ transport: services.transport?.(arcTestnet), midenRpcUrl: services.midenRpcUrl,
    discoverArcDeposits: services.discoverArcDeposits, getNoteBlock: services.getNoteBlock, fetch: services.fetch });
  return {
    routes: [directArc],
    parse: (value, owner) => wrap(unwrap(value, owner)),
    evidence(saved) {
      const { approval, deposit } = unwrap(saved, saved);
      return { depositAttempted: !!deposit, sourceHash: deposit?.hash, approvalHash: approval?.hash };
    },
    async quote(input, signal) {
      signal.throwIfAborted();
      if (input.route !== directArc.id) throw new BridgeError('Select Arc Testnet.');
      return wrap(prepareArcDeposit(input));
    },
    async check(input, signal, recoveredHash): Promise<ProviderStatus> {
      const status = await bridge.check(unwrap(input, input), signal, recoveredHash);
      const { step, transfer } = status;
      return {
        transfer: wrap(transfer), message: step === 'depositing' && services.discoverArcDeposits === false && !transfer.deposit?.hash
          ? 'Another deposit could match this amount. Enter the original Arc hash from your wallet.' : messages[step],
        step: step === 'approve' || step === 'deposit' || step === 'reverted' || step === 'expired' || step === 'delivered' ? step : 'pending',
        sourceHash: transfer.deposit?.hash, approvalHash: transfer.approval?.hash,
        recoverHash: step === 'approving' || step === 'depositing',
        ...(step === 'delivered' && { noteId: status.noteId, block: status.block }),
        details: [{ label: 'Circle fee limit', value: '0 USDC' }, { label: 'Circle xReserve contract', value: arcRoute.xReserve }],
      };
    },
    async submit(input, action, options) {
      if (action !== 'approve' && action !== 'deposit') throw new BridgeError('Invalid Arc action.');
      return wrap(await bridge.submit(unwrap(input, input), action, {
        signal: options.signal,
        save: (next, previous) => options.save(wrap(next), wrap(previous)),
        prepareWallet: (sender, signal, call) => options.prepareWallet(sender, signal, { ...call, value: 0n }),
        send: (call, signal, recordHash) => options.send({ ...call, value: 0n }, signal, recordHash),
      }));
    },
  };
}

/** Resolve from the pinned catalog. Never take a provider or URL from a receipt. */
export async function fundingProvider(id: string, services: FundingServices = {}): Promise<FundingProvider> {
  const route = fundingRoute(id);
  if (route.id === directArc.id) return createArcProvider(services);
  if (route.provider === 'agglayer') return (await import('./agglayer.ts')).createAgglayerProvider(services);
  if (route.provider === 'epoch') return (await import('./epoch.ts')).createEpochProvider(services);
  return (await import('./cctp.ts')).createCctpProvider(services);
}
