import { pad, toHex, type Hex } from 'viem';
import { arcRoute, embeddedId, type ArcTransfer } from './terms.ts';
import { BridgeError } from '../../core/errors.ts';
import { isHash } from '../../core/validation.ts';
import { littleEndianWords, publicMintNote } from '../../miden/mint-note.ts';

// Circle DepositIntent v1. Compare every field apart from the attested nonce
// to the same terms already verified in the DepositedToRemote event.
export function readNonce(response: unknown, transfer: ArcTransfer): Hex | undefined {
  if (!response || typeof response !== 'object' || !('attestations' in response) || !Array.isArray(response.attestations)) {
    throw new BridgeError('Circle returned an invalid response. Check this deposit again.');
  }
  const { midenDomain, faucetId, usdc } = arcRoute;
  const matches = response.attestations.filter(item =>
    (item?.remoteDomain === midenDomain || item?.remoteDomain === String(midenDomain)) && item.attestation);
  if (!matches.length) return;
  const [{ payload, attestation }] = matches;
  const expected = [
    '0x5a2e0acd00000001', toHex(BigInt(transfer.amount), { size: 32 }).slice(2),
    toHex(midenDomain, { size: 4 }).slice(2), embeddedId(faucetId).slice(2), embeddedId(transfer.recipient).slice(2),
    pad(usdc).slice(2), pad(transfer.sender).slice(2), '0'.repeat(64),
  ].join('').toLowerCase();
  const nonce = typeof payload === 'string' ? '0x' + payload.slice(expected.length, -8) : '';
  if (matches.length !== 1 || typeof attestation !== 'string' || !/^0x(?:[\da-f]{2})+$/i.test(attestation) ||
      !isHash(nonce) || payload.toLowerCase() !== expected + nonce.slice(2).toLowerCase() + '00000000') {
    throw new BridgeError('Circle’s attestation does not match this deposit.');
  }
  return nonce;
}

export async function fetchAttestation(hash: Hex, signal: AbortSignal, request = fetch): Promise<unknown> {
  const response = await request('https://xreserve-api-testnet.circle.com/v1/attestations?txHash=' + hash,
    { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (response.status === 404) return { attestations: [] };
  if (!response.ok) throw new BridgeError('Circle is unavailable. Check this deposit again.');
  return response.json();
}

export function arcNoteId(transfer: ArcTransfer, nonce: Hex) {
  return publicMintNote(arcRoute.faucetId, transfer.recipient, BigInt(transfer.amount), littleEndianWords(nonce));
}
