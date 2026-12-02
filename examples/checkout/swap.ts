import { Transaction } from '@miden-sdk/miden-wallet-adapter-base';

const privateOrder = /^s\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.[0-9a-f]{64}$/;

export const swapOrderNonce = (id: string) => privateOrder.exec(id)?.[1];

export async function readSwapOffer(data: FormData, testnetId: RegExp, account: string, hostOrigin: string, nonce: string) {
  const file = data.get('offerFile');
  if (!(file instanceof File) || !/\.miden$/i.test(file.name) || !file.size || file.size > 64 * 1024) {
    throw new Error('Choose a nonempty .miden offer file up to 64 KiB.');
  }
  const noteId = String(data.get('noteId') ?? '').trim().toLowerCase();
  const faucet = String(data.get('receiveFaucetId') ?? '').trim().toLowerCase();
  const units = String(data.get('receiveAmount') ?? '').trim();
  if (!/^0x[0-9a-f]{64}$/i.test(noteId) || !testnetId.test(faucet)) {
    throw new Error('Enter the original 32-byte offer note ID and the testnet issuer of the asset you receive.');
  }
  const amount = Number(units);
  if (!/^[1-9][0-9]*$/.test(units) || !Number.isSafeInteger(amount)) {
    throw new Error('Enter a whole amount from 1 through 9007199254740991 base units.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  // A fresh nonce keeps the same private offer from producing a shared identifier across orders.
  const fields = ['gotty.checkout.privateSwapFill.v1', location.origin, hostOrigin, account, nonce, noteId, faucet, amount];
  const prefix = new TextEncoder().encode(JSON.stringify(fields));
  const content = new Uint8Array(prefix.length + bytes.length);
  content.set(prefix);
  content.set(bytes, prefix.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', content));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return { id: `s.${nonce}.${hex}`, transaction: Transaction.createConsumeTransaction(faucet, noteId, 'private', amount, bytes) };
}
