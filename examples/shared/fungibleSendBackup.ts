import type { FungibleAmount, NonFungibleAsset, OperationHandle, PrivateFungibleNoteFile, PrivateNonFungibleNoteFile } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';
import { validateAmount } from '@gotty/miden/miden/amount';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';
import { decodeBytes, encodeBytes, sameBytes } from './swapBackup';

export type SendFile = PrivateFungibleNoteFile | PrivateNonFungibleNoteFile;
export type SendAssets = { assets: readonly FungibleAmount[] } | { asset: NonFungibleAsset };
export type SendBackup = { operation: OperationHandle; file: SendFile };
const fungibleFormat = 'gotty-private-fungible-send-v1';
const nonFungibleFormat = 'gotty-private-non-fungible-send-v1';

export function sameAssets(a: readonly FungibleAmount[], b: readonly FungibleAmount[]) {
  return a.length === b.length && a.every((asset, i) => asset.faucetId === b[i].faucetId && asset.amount === b[i].amount);
}

export function sameSendAssets(a: SendAssets, b: SendAssets) {
  if ('asset' in a) return 'asset' in b && a.asset.issuerId === b.asset.issuerId &&
    a.asset.vaultKey === b.asset.vaultKey && a.asset.value === b.asset.value;
  return 'assets' in b && sameAssets(a.assets, b.assets);
}

export function senderBackupBlob({ operation, file }: SendBackup): Blob {
  const format = 'asset' in file ? nonFungibleFormat : fungibleFormat;
  const terms = 'asset' in file ? { asset: file.asset } : { assets: file.assets.map(asset => ({ faucetId: asset.faucetId, amount: asset.amount.toString() })) };
  return new Blob([JSON.stringify({ format, operation, file: { ...file, ...terms, bytes: encodeBytes(file.bytes) } })], { type: 'application/json' });
}

export async function readSenderBackup(input: File, accountId: string): Promise<SendBackup> {
  if (!input.size || input.size > 128 * 1024) throw new Error('Choose a sender backup of up to 128 KiB.');
  const saved = JSON.parse(await input.text());
  if (saved?.format !== fungibleFormat && saved?.format !== nonFungibleFormat) throw new Error('Choose the private sender backup JSON.');
  const operation = parseOperationHandle(saved.operation, accountId);
  const file = saved.file;
  if (!file || file.senderId !== accountId || file.proposalId !== operation.proposalId ||
      typeof file.noteId !== 'string' || !/^0x[0-9a-f]{64}$/.test(file.noteId)) throw new Error('The saved note does not match this sender and proposal.');
  if ('amount' in file || 'faucetId' in file || ('asset' in file && 'assets' in file)) {
    throw new Error('Choose a sender backup with one asset description.');
  }
  const bytes = decodeBytes(file.bytes);
  if (!bytes.length || bytes.length > 64 * 1024) throw new Error('The sender backup contains an invalid private note file.');
  const note = { proposalId: operation.proposalId, senderId: accountId, recipientId: toTestnetAccountId(file.recipientId), noteId: file.noteId, bytes };
  if (saved.format === nonFungibleFormat) {
    const asset = file.asset;
    if (!asset || typeof asset.vaultKey !== 'string' || !/^0x[0-9a-f]{64}$/.test(asset.vaultKey) ||
        typeof asset.value !== 'string' || !/^0x[0-9a-f]{64}$/.test(asset.value)) throw new Error('Choose a sender backup with one complete non-fungible asset.');
    return { operation, file: { ...note, asset: { issuerId: toTestnetAccountId(asset.issuerId), vaultKey: asset.vaultKey, value: asset.value } } };
  }
  if (!Array.isArray(file.assets) || !file.assets.length || file.assets.length > 16) throw new Error('Choose a sender backup with one to sixteen fungible issuers.');
  const assets = file.assets.map((line: { faucetId: string; amount: string }) => {
    if (!line || typeof line.amount !== 'string' || !/^[1-9]\d{0,18}$/.test(line.amount)) throw new Error('Invalid base units in the sender backup.');
    return { faucetId: toTestnetAccountId(line.faucetId), amount: validateAmount(BigInt(line.amount)) };
  });
  if (new Set(assets.map((asset: FungibleAmount) => asset.faucetId)).size !== assets.length) throw new Error('The backup contains a duplicate issuer.');
  return { operation, file: { ...note, assets } };
}

const sendKinds = ['fungible', 'non-fungible'] as const;
type SendKind = typeof sendKinds[number];
export type SavedSends = { rows: SendBackup[]; unavailable: SendKind[] };

async function openSends(kind: SendKind): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(`gotty-example-private-${kind}-sends-testnet`, 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('sends', { keyPath: ['wallet', 'operation.accountId', 'operation.proposalId'] });
      store.createIndex('byAccount', ['wallet', 'operation.accountId']);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function readSends(kind: SendKind, wallet: string, accountId: string): Promise<SendBackup[]> {
  const db = await openSends(kind);
  try {
    return await new Promise<SendBackup[]>((resolve, reject) => {
      const read = db.transaction('sends').objectStore('sends').index('byAccount').getAll([wallet.toLowerCase(), accountId]);
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
  } finally { db.close(); }
}

export async function savedSends(wallet: string, accountId: string): Promise<SavedSends> {
  // Existing wallet tabs read the original database and understand only its fungible rows.
  const reads = await Promise.allSettled(sendKinds.map(kind => readSends(kind, wallet, accountId)));
  return {
    rows: reads.flatMap(read => read.status === 'fulfilled' ? read.value : []),
    unavailable: sendKinds.filter((_, i) => reads[i].status === 'rejected'),
  };
}

export function mergeSendBackup(previous: SendBackup | undefined, operation: OperationHandle, file?: SendFile): SendBackup {
  const original = previous?.file ?? file;
  if (!original || original.senderId !== operation.accountId || original.proposalId !== operation.proposalId ||
      (file && (file.proposalId !== original.proposalId || file.senderId !== original.senderId ||
        file.recipientId !== original.recipientId || file.noteId !== original.noteId ||
        !sameSendAssets(file, original) || !sameBytes(file.bytes, original.bytes)))) {
    throw new Error('The note file conflicts with the saved private transfer.');
  }
  return { operation: mergeOperationHandle(previous?.operation, operation), file: original };
}

/** Commit original bytes and monotonically update the handle for the same proposal, including across tabs. */
export async function saveSendBackup(walletAddress: string, operation: OperationHandle, signal: AbortSignal, source?: SendFile | SendAssets): Promise<SendBackup> {
  signal.throwIfAborted();
  const wallet = walletAddress.toLowerCase();
  const db = await openSends(source && 'asset' in source ? 'non-fungible' : 'fungible');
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
          saved = mergeSendBackup(read.result, operation, source && 'bytes' in source ? source : undefined);
          store.put({ wallet, ...saved });
        } catch (error) { failure = error; tx.abort(); }
      };
    });
  } finally { db.close(); }
}
