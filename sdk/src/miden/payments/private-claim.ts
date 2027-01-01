import { sessionSignal } from '../../lifetime.ts';
import { AccountConflictError } from '../errors.ts';
import {
  authenticatePrivateClaim, authenticatePrivateNonFungibleClaim, checkPrivateClaimFileSize, inspectPrivateFungibleClaim,
  inspectPrivateNonFungibleClaim,
} from '../notes/private.ts';
import type {
  PrivateClaimOptions, PrivateClaimReview, PrivateFungibleClaimOptions, PrivateFungibleClaimReview,
  PrivateNonFungibleClaimOptions, PrivateNonFungibleClaimReview,
} from '../notes/types.ts';
import { bindOption, type Preparation } from '../proposals/preparation.ts';
import type { ProvingMode } from '../proving/policy.ts';
import { reviewPayment } from './review.ts';

export async function preparePrivateClaim<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: PrivateClaimOptions<Mode>): Promise<PrivateClaimReview> {
  const { faucetId, amount, noteId, noteBytes, signal, reusePendingProposal, confirmDisclosure } = options;
  const review = await prepareSuppliedClaim(io, 'legacy', {
    noteId, noteBytes, signal, reusePendingProposal, expectedAssets: [{ faucetId, amount }],
    confirmDisclosure: ({ assets, ...details }, active) =>
      typeof confirmDisclosure === 'function' && confirmDisclosure.call(options, { ...details, ...assets[0] }, active),
  });
  const { assets, ...details } = review;
  return Object.freeze({ ...details, ...assets[0] });
}

export function preparePrivateFungibleClaim<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: PrivateFungibleClaimOptions<Mode>): Promise<PrivateFungibleClaimReview> {
  return prepareSuppliedClaim(io, 'fungible', options);
}

export function preparePrivateNonFungibleClaim<Mode extends ProvingMode>(io: Preparation<Mode>,
  options: PrivateNonFungibleClaimOptions<Mode>): Promise<PrivateNonFungibleClaimReview> {
  return prepareSuppliedClaim(io, 'nonFungible', options);
}

function prepareSuppliedClaim<Mode extends ProvingMode>(io: Preparation<Mode>,
  kind: 'fungible' | 'legacy', options: PrivateFungibleClaimOptions<Mode>): Promise<PrivateFungibleClaimReview>;
function prepareSuppliedClaim<Mode extends ProvingMode>(io: Preparation<Mode>,
  kind: 'nonFungible', options: PrivateNonFungibleClaimOptions<Mode>): Promise<PrivateNonFungibleClaimReview>;
async function prepareSuppliedClaim<Mode extends ProvingMode>(io: Preparation<Mode>,
  ...args: [kind: 'nonFungible', options: PrivateNonFungibleClaimOptions<Mode>] |
  [kind: 'fungible' | 'legacy', options: PrivateFungibleClaimOptions<Mode>]) {
  const [kind, options] = args;
  const caller = options.signal;
  const signal = sessionSignal(io.authority.signal, caller);
  const check = () => io.check(signal);
  check();
  const original = options.noteBytes;
  checkPrivateClaimFileSize(original);
  const noteBytes = Uint8Array.from(original);
  const request = kind === 'nonFungible' ? {
    kind: 'nonFungible' as const, payment: inspectPrivateNonFungibleClaim(noteBytes, options.noteId, io.id, options.expectedAsset, io.config.network),
    confirm: bindOption(options, options.confirmDisclosure),
  } : {
    kind: 'fungible' as const, payment: inspectPrivateFungibleClaim(noteBytes, options.noteId, io.id, options.expectedAssets, 'any', io.config.network),
    confirm: bindOption(options, options.confirmDisclosure),
  };
  const { reusePendingProposal = false } = options;
  return io.prepareNote(signal, async () => {
    check();
    if (io.transactions.pending) throw new AccountConflictError('account_busy');
    if (request.kind === 'nonFungible') {
      const authenticated = await authenticatePrivateNonFungibleClaim(io.client, io.rpc, io.config, noteBytes, request.payment, request.confirm, signal);
      check();
      return reviewPayment(io, { kind: 'claim', authenticated, note: { id: authenticated.noteId }, asset: request.payment.asset, requireV2: true },
        reusePendingProposal, caller);
    }
    const authenticated = await authenticatePrivateClaim(io.client, io.rpc, io.config, noteBytes, request.payment, request.confirm, signal);
    check();
    return reviewPayment(io, { kind: 'claim', authenticated, note: { id: authenticated.noteId }, assets: request.payment.assets, requireV2: kind !== 'legacy' },
      reusePendingProposal, caller);
  });
}
