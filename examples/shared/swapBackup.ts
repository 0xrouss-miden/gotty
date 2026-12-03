import type { OperationHandle, SwapAsset, SwapOfferFiles } from '@gotty/miden';

export type MakerBackup = { files: SwapOfferFiles; operation: OperationHandle };

const format = 'gotty-private-swap-maker-v1';

export function encodeBytes(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodeBytes(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value.length === 0) throw new Error('The backup is missing a note file.');
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

function asset(value: Record<string, unknown> | null): SwapAsset {
  if (!value || typeof value.faucetId !== 'string' || typeof value.amount !== 'string' || !/^[1-9]\d{0,19}$/.test(value.amount)) {
    throw new Error('The backup contains invalid swap terms.');
  }
  return { faucetId: value.faucetId, amount: BigInt(value.amount) };
}

export function makeBackup({ files, operation }: MakerBackup): Blob {
  const descriptor = (a: SwapAsset) => ({ faucetId: a.faucetId, amount: a.amount.toString() });
  return new Blob([JSON.stringify({ format, operation, makerId: files.makerId, proposalId: files.proposalId, noteId: files.noteId,
    offer: descriptor(files.offer), request: descriptor(files.request), offerFile: encodeBytes(files.offerFile), returnFile: encodeBytes(files.returnFile) })],
  { type: 'application/json' });
}

export async function readBackup(file: File, accountId: string): Promise<MakerBackup> {
  if (file.size > 8 * 1024 * 1024) throw new Error('The selected maker backup exceeds 8 MiB.');
  let saved;
  try { saved = JSON.parse(await file.text()); }
  catch { throw new Error('Select the maker recovery file saved before approval.'); }
  if (!saved || saved.format !== format || typeof saved.proposalId !== 'string' || typeof saved.noteId !== 'string') {
    throw new Error('Select the maker recovery file saved before approval.');
  }
  if (saved.makerId !== accountId) throw new Error('This maker backup belongs to a different Miden account.');
  const handle = saved.operation;
  if (handle?.version !== 1 || handle.network !== 'testnet' || handle.accountId !== accountId || handle.proposalId !== saved.proposalId) {
    throw new Error('The saved creation operation does not match this offer and account.');
  }
  // The SDK validates the complete handle against this session and the files before restoring a signed creation.
  return { operation: handle, files: { makerId: accountId, proposalId: saved.proposalId, noteId: saved.noteId,
    offer: asset(saved.offer), request: asset(saved.request), offerFile: decodeBytes(saved.offerFile), returnFile: decodeBytes(saved.returnFile) } };
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, i) => byte === right[i]);
}
