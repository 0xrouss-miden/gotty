import type { FungibleAmount, OperationHandle, PrivateFungibleNoteFile } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { validateAmount } from '@gotty/miden/miden/amount';
import { mergeOperationHandle, parseOperationHandle } from './operationHandle';
import { decodeBytes, encodeBytes, sameBytes } from './swapBackup';

export type SendBackup = { operation: OperationHandle; file: PrivateFungibleNoteFile };
const format = 'gotty-private-fungible-send-v1';

export function sameAssets(a: readonly FungibleAmount[], b: readonly FungibleAmount[]) {
  return a.length === b.length && a.every((asset, i) => asset.faucetId === b[i].faucetId && asset.amount === b[i].amount);
}

export function senderBackupBlob({ operation, file }: SendBackup): Blob {
  const assets = file.assets.map(asset => ({ faucetId: asset.faucetId, amount: asset.amount.toString() }));
  return new Blob([JSON.stringify({ format, operation, file: { ...file, assets, bytes: encodeBytes(file.bytes) } })], { type: 'application/json' });
}

export async function readSenderBackup(input: File, accountId: string): Promise<SendBackup> {
  if (!input.size || input.size > 128 * 1024) throw new Error('Choose a sender backup of up to 128 KiB.');
  const saved = JSON.parse(await input.text());
  if (saved?.format !== format) throw new Error('Choose the private sender backup JSON.');
  const operation = parseOperationHandle(saved.operation, accountId);
  const file = saved.file;
  if (!file || file.senderId !== accountId || file.proposalId !== operation.proposalId ||
      typeof file.noteId !== 'string' || !/^0x[0-9a-f]{64}$/.test(file.noteId) || !Array.isArray(file.assets) ||
      !file.assets.length || file.assets.length > 16) throw new Error('The saved note does not match this sender and proposal.');
  const assets = file.assets.map((line: { faucetId: string; amount: string }) => {
    if (!line || typeof line.amount !== 'string' || !/^[1-9]\d{0,18}$/.test(line.amount)) throw new Error('Invalid base units in the sender backup.');
    return { faucetId: toTestnetAccountId(line.faucetId), amount: validateAmount(BigInt(line.amount)) };
  });
  if (new Set(assets.map((asset: FungibleAmount) => asset.faucetId)).size !== assets.length) throw new Error('The backup contains a duplicate issuer.');
  const bytes = decodeBytes(file.bytes);
  if (!bytes.length || bytes.length > 64 * 1024) throw new Error('The sender backup contains an invalid private note file.');
  return { operation, file: { proposalId: operation.proposalId, senderId: accountId, recipientId: toTestnetAccountId(file.recipientId), noteId: file.noteId, assets, bytes } };
}

async function openSends(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('gotty-example-private-fungible-sends-testnet', 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('sends', { keyPath: ['wallet', 'operation.accountId', 'operation.proposalId'] });
      store.createIndex('byAccount', ['wallet', 'operation.accountId']);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

export async function savedSends(wallet: string, accountId: string): Promise<SendBackup[]> {
  const db = await openSends();
  try {
    return await new Promise<SendBackup[]>((resolve, reject) => {
      const read = db.transaction('sends').objectStore('sends').index('byAccount').getAll([wallet.toLowerCase(), accountId]);
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
  } finally { db.close(); }
}

/** Commit original bytes and monotonically update the handle for the same proposal, including across tabs. */
export async function saveSendBackup(walletAddress: string, operation: OperationHandle, signal: AbortSignal, file?: PrivateFungibleNoteFile): Promise<SendBackup> {
  signal.throwIfAborted();
  const wallet = walletAddress.toLowerCase();
  const db = await openSends();
  try {
    signal.throwIfAborted();
    return await new Promise<SendBackup>((resolve, reject) => {
      const tx = db.transaction('sends', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('sends');
      const read = store.get([wallet, operation.accountId, operation.proposalId]);
      let saved: SendBackup, failure: unknown;
      const abort = () => tx.abort();
      signal.addEventListener('abort', abort, { once: true });
      tx.onabort = () => { signal.removeEventListener('abort', abort); reject(failure ?? signal.reason ?? tx.error ?? new Error('The sender backup could not be saved.')); };
      tx.oncomplete = () => { signal.removeEventListener('abort', abort); resolve(saved); };
      read.onsuccess = () => {
        try {
          signal.throwIfAborted();
          const previous: SendBackup | undefined = read.result;
          const original = previous?.file ?? file;
          if (!original || original.senderId !== operation.accountId || original.proposalId !== operation.proposalId ||
              (file && (file.proposalId !== original.proposalId || file.senderId !== original.senderId ||
                file.recipientId !== original.recipientId || file.noteId !== original.noteId ||
                !sameAssets(file.assets, original.assets) || !sameBytes(file.bytes, original.bytes)))) {
            throw new Error('The note file conflicts with the saved private transfer.');
          }
          saved = { operation: mergeOperationHandle(previous?.operation, operation), file: original };
          store.put({ wallet, ...saved });
        } catch (error) { failure = error; tx.abort(); }
      };
    });
  } finally { db.close(); }
}
