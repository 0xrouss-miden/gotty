import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { PrivateNonFungibleClaimReview } from '@gotty/miden';
import { toTestnetAccountId } from '@gotty/miden/dapp';

type Piece = PrivateNonFungibleClaimReview['asset'];
export type PieceClaimInput = { noteId: string; expectedAsset: Piece; noteBytes: Uint8Array };

function hexWord(value: unknown, label: string) {
  if (typeof value !== 'string' || value.length !== 66 || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Error(`Use a complete 32-byte hex ${label} from the delivery order.`);
  return value.toLowerCase();
}

function orderAccountId(input: unknown, field: string) {
  if (typeof input === 'string') {
    try { return toTestnetAccountId(input); } catch { /* Report which order field needs attention. */ }
  }
  throw new Error(`Use a testnet address or hex account ID for the ${field}.`);
}

function readOrder(text: string, accountId: string) {
  let order: { noteId?: unknown; recipientId?: unknown; expectedAsset?: { issuerId?: unknown; vaultKey?: unknown; value?: unknown } } | null;
  try { order = JSON.parse(text); } catch { throw new Error('Paste the delivery order as JSON.'); }
  const asset = order?.expectedAsset;
  if (!order || !asset || typeof asset !== 'object') throw new Error('Include the expected asset issuer, vault key and value from your order.');
  if (order.recipientId !== undefined && orderAccountId(order.recipientId, 'recipient') !== accountId) {
    throw new Error('Open the Miden account identified as the recipient in the delivery order.');
  }
  const expectedAsset = { issuerId: orderAccountId(asset.issuerId, 'asset issuer'), vaultKey: hexWord(asset.vaultKey, 'vault key'), value: hexWord(asset.value, 'asset value') };
  return { noteId: hexWord(order.noteId, 'note ID'), expectedAsset };
}

export function PieceFields({ asset }: { asset: Piece }) {
  return <><dt>Asset issuer</dt><dd><code>{asset.issuerId}</code></dd>
    <dt>Vault key</dt><dd><code>{asset.vaultKey}</code></dd>
    <dt>Asset value</dt><dd><code>{asset.value}</code></dd></>;
}

export function NonFungibleClaimForm({ accountId, signal, disabled, prepare }: {
  accountId: string; signal: AbortSignal; disabled: boolean; prepare(input: PieceClaimInput): void;
}) {
  const reader = useRef<FileReader | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  function stopReading() {
    const previous = reader.current;
    reader.current = null;
    previous?.abort();
  }
  useLayoutEffect(() => {
    signal.addEventListener('abort', stopReading, { once: true });
    return () => { signal.removeEventListener('abort', stopReading); stopReading(); };
  }, [signal]);
  function selectionChanged() {
    stopReading();
    setReading(false);
    setError('');
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    selectionChanged();
    if (disabled || signal.aborted) return;
    const data = new FormData(event.currentTarget);
    const file = data.get('original');
    try {
      if (!(file instanceof File) || !file.size || file.size > 64 * 1024) throw new Error('Choose a nonempty private note file of up to 64 KiB.');
      const order = readOrder(String(data.get('order')), accountId);
      const pending = new FileReader();
      reader.current = pending;
      setReading(true);
      pending.onloadend = () => {
        if (reader.current !== pending || signal.aborted) return;
        reader.current = null;
        setReading(false);
        if (!(pending.result instanceof ArrayBuffer)) { setError('The selected private note file could not be read.'); return; }
        prepare({ ...order, noteBytes: new Uint8Array(pending.result) });
      };
      pending.readAsArrayBuffer(file);
    } catch (failure) {
      stopReading();
      setReading(false);
      setError(failure instanceof Error ? failure.message : 'Check the file and delivery order.');
    }
  }
  return <section><details><summary>Claim a private non-fungible asset</summary>
    <p>Copy the expected asset from your delivery order and select the original private note from its sender.</p>
    <form className="claim-assets-form" onSubmit={submit} onChange={selectionChanged}><fieldset disabled={disabled}>
      <legend>Private note and delivery order</legend>
      <label>Delivery order JSON<textarea name="order" rows={5} autoComplete="off" spellCheck={false} required
        placeholder={'{"noteId":"0x…","expectedAsset":{"issuerId":"0x…","vaultKey":"0x…","value":"0x…"}}'} /></label>
      <label>Original private non-fungible note<input type="file" name="original" accept=".miden,.note,application/octet-stream" required /></label>
      <button disabled={reading}>{reading ? 'Reading private note…' : 'Review non-fungible claim'}</button>
    </fieldset>{error && <p role="alert">{error}</p>}</form>
  </details></section>;
}
