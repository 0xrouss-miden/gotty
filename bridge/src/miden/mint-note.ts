import { hexToBytes, type Hex } from 'viem';
import { BridgeError } from '../core/errors.ts';
import { isHash } from '../core/validation.ts';
import { handles } from './handles.ts';

export function littleEndianWords(hex: Hex) {
  const bytes = hexToBytes(hex);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / 4 }, (_, i) => BigInt(view.getUint32(i * 4, true)));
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
