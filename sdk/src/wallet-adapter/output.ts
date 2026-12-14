import type { Note } from '@miden-sdk/miden-sdk';
import type { PublicPaymentOutput } from '../dapp/client.ts';
import { whileActive } from '../lifetime.ts';
import { noteAssetCount, withNativeHandles } from '../miden/native-handles.ts';

/** Load the merchant's WASM only after the wallet has returned the output of this invoice. */
export async function deserializePaymentOutput(output: PublicPaymentOutput,
  terms: { payer: string; recipient: string; faucet: string; amount: bigint }, signal: AbortSignal, check: () => void): Promise<Note> {
  check();
  const miden = await whileActive(signal, () => import('@miden-sdk/miden-sdk/lazy'));
  check();
  await whileActive(signal, () => miden.MidenClient.ready());
  check();
  const note = miden.Note.deserialize(output.bytes);
  try {
    const matches = withNativeHandles(own => {
      const metadata = own(note.metadata());
      const recipient = own(note.recipient());
      const account = own(miden.AccountId.fromHex(terms.recipient));
      const storage = own(recipient.storage()).items().map(own);
      const assets = own(note.assets());
      const fungibles = assets.fungibleAssets().map(own);
      return own(note.id()).toString() === output.noteId && metadata.noteType() === miden.NoteType.Public &&
        own(metadata.sender()).toString() === terms.payer && own(metadata.tag()).asU32() === own(miden.NoteTag.withAccountTarget(account)).asU32() &&
        own(own(recipient.script()).root()).toHex() === own(own(miden.NoteScript.p2id()).root()).toHex() &&
        storage.length === 4 && storage[0].asInt() === own(account.suffix()).asInt() && storage[1].asInt() === own(account.prefix()).asInt() &&
        storage[2].asInt() === 0n && storage[3].asInt() === 0n && note.attachments().map(own).length === 0 &&
        fungibles.length === 1 && own(fungibles[0].faucetId()).toString() === terms.faucet && fungibles[0].amount() === terms.amount &&
        noteAssetCount(assets) === 1;
    });
    const canonical = note.serialize();
    if (!matches || canonical.length !== output.bytes.length || !canonical.every((byte, i) => byte === output.bytes[i])) {
      throw new Error('The output note does not match the public invoice.');
    }
    check();
    return note;
  } catch (error) { note.free(); throw error; }
}
