import { hexToBytes, pad, toHex, type Hex } from 'viem';
import { arcRoute, BridgeError, embeddedId, isHash, type ArcTransfer } from './arc.ts';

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

export function handles() {
  const resources: { free(): void }[] = [];
  return {
    keep<T extends { free(): void }>(value: T) { resources.push(value); return value; },
    close() { for (const resource of resources.reverse()) resource.free?.(); },
  };
}

export async function validateRecipient(id: Hex) {
  const { AccountId } = await import('@miden-sdk/miden-sdk');
  try { AccountId.fromHex(id).free?.(); }
  catch { throw new BridgeError('Invalid Miden account ID.'); }
}

export function littleEndianWords(hex: Hex) {
  const bytes = hexToBytes(hex);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / 4 }, (_, i) => BigInt(view.getUint32(i * 4, true)));
}

export function arcNoteId(transfer: ArcTransfer, nonce: Hex) {
  return publicMintNote(arcRoute.faucetId, transfer.recipient, BigInt(transfer.amount), littleEndianWords(nonce));
}

// Both bridges use a faucet-issued P2ID with a provider-specific serial.
export async function publicMintNote(issuer: Hex, account: Hex, amount: bigint, inputs: bigint[]): Promise<Hex> {
  const sdk = await import('@miden-sdk/miden-sdk');
  const { keep, close } = handles();
  try {
    const limbs = new sdk.FeltArray(); // Consumed by hashElements.
    for (const input of inputs) limbs.push(keep(new sdk.Felt(input)));
    const serial = keep(sdk.Poseidon2.hashElements(limbs));
    const faucet = keep(sdk.AccountId.fromHex(issuer));
    const target = keep(sdk.AccountId.fromHex(account));
    const assets = keep(new sdk.NoteAssets());
    assets.push(keep(new sdk.FungibleAsset(faucet, amount)));
    const template = keep(sdk.Note.createP2IDNote(faucet, target, assets, sdk.NoteType.Public, keep(new sdk.NoteAttachment())));
    const recipient = keep(new sdk.NoteRecipient(serial, keep(template.script()), keep(keep(template.recipient()).storage())));
    const metadata = keep(new sdk.NoteMetadata(faucet, sdk.NoteType.Public, keep(sdk.NoteTag.withAccountTarget(target))));
    const id = keep(keep(new sdk.Note(assets, metadata, recipient)).id()).toString();
    if (!isHash(id)) throw new BridgeError('Invalid mint note ID.');
    return id;
  } finally { close(); }
}

export async function readNoteBlock(noteId: Hex, rpcUrl: string) {
  const { Endpoint, NoteId, RpcClient } = await import('@miden-sdk/miden-sdk');
  const { keep, close } = handles();
  try {
    const rpc = keep(new RpcClient(new Endpoint(rpcUrl)));
    const notes = await rpc.getNotesById([NoteId.fromHex(noteId)]);
    const note = notes.map(keep).find(item => keep(item.noteId).toString() === noteId);
    if (note) return keep(keep(note.inclusionProof).location()).blockNum();
  } finally { close(); }
}
