import { Transaction } from '@miden-sdk/miden-wallet-adapter-base';

export async function readSwapOffer(data: FormData, testnetId: RegExp): Promise<Transaction> {
  const file = data.get('offerFile');
  if (!(file instanceof File) || !/\.miden$/i.test(file.name) || !file.size || file.size > 64 * 1024) {
    throw new Error('Choose a nonempty .miden offer file up to 64 KiB.');
  }
  const noteId = String(data.get('noteId') ?? '').trim();
  const faucet = String(data.get('receiveFaucetId') ?? '').trim();
  const units = String(data.get('receiveAmount') ?? '').trim();
  if (!/^0x[0-9a-f]{64}$/i.test(noteId) || !testnetId.test(faucet)) {
    throw new Error('Enter the original 32-byte offer note ID and the testnet issuer of the asset you receive.');
  }
  const amount = Number(units);
  if (!/^[1-9][0-9]*$/.test(units) || !Number.isSafeInteger(amount)) {
    throw new Error('Enter a whole amount from 1 through 9007199254740991 base units.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  return Transaction.createConsumeTransaction(faucet, noteId.toLowerCase(), 'private', amount, bytes);
}
