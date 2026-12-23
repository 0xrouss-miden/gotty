import { useEffect, useReducer, useRef, useState } from 'react';
import { PilotError, type MidenSession, type PrivateNoteDisclosure, type ProvingMode } from '@gotty/miden';
import { ProverDetails } from '../../../examples/shared/Proving.tsx';
import { amountText } from '../assets.ts';
import { midenConfig } from '../config.ts';
import { ErrorMessage, Modal } from './shared.tsx';

const maxFileSize = 8 * 1024 * 1024;

/** Hand the recipient's file to the browser as a normal download. */
export function downloadNoteFile(noteId: string, bytes: Uint8Array, faucetId: string) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const file = new Blob([JSON.stringify({ version: 1, noteId, faucetId, bytes: btoa(binary) })], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = `miden-note-${noteId}.json`;
  link.click();
  // The browser can still be reading the file when click() returns.
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

export interface ReceivedNoteFile { noteId: string; bytes: Uint8Array; claimedFaucetId?: string }

export async function readNoteDocument(file: File): Promise<ReceivedNoteFile> {
  if (file.size > maxFileSize) throw new PilotError('Choose a Gotty private payment note file under 8 MiB.');
  try {
    const data = JSON.parse(await file.text());
    if (data.version !== 1 || typeof data.noteId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(data.noteId) ||
        typeof data.bytes !== 'string' || !data.bytes.length ||
        (data.faucetId !== undefined && (typeof data.faucetId !== 'string' || !/^0x[0-9a-f]{30}$/i.test(data.faucetId)))) throw new Error();
    return { noteId: data.noteId, bytes: Uint8Array.from(atob(data.bytes), char => char.charCodeAt(0)), claimedFaucetId: data.faucetId?.toLowerCase() };
  } catch {
    throw new PilotError('Choose the original Gotty JSON file containing the private note and its ID.');
  }
}

export function ImportNoteForm({ nativeFaucetId, importFile, busy, error }: {
  nativeFaucetId: string; importFile: (file: ReceivedNoteFile, expectedIssuer: string) => void; busy: boolean; error?: string;
}) {
  const [note, setNote] = useState<ReceivedNoteFile>();
  const [expectedIssuer, setExpectedIssuer] = useState(nativeFaucetId);
  const [fileError, setFileError] = useState<string>();
  const selection = useRef(0);

  async function selectFile(file: File) {
    const current = ++selection.current;
    setNote(undefined);
    setFileError(undefined);
    try {
      const next = await readNoteDocument(file);
      if (current !== selection.current) return;
      setExpectedIssuer(next.claimedFaucetId && next.claimedFaucetId !== nativeFaucetId ? '' : nativeFaucetId);
      setNote(next);
    } catch (failure) {
      if (current === selection.current) setFileError(failure instanceof Error ? failure.message : 'Unable to read this note file.');
    }
  }

  return <form className="form-stack" onSubmit={event => {
    event.preventDefault();
    if (note && expectedIssuer.trim()) importFile(note, expectedIssuer.trim());
  }}>
    <label>Import private note file<input type="file" accept=".json,application/json" disabled={busy} onChange={event => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) void selectFile(file);
    }} /></label>
    {note && <>
      <dl className="review-details">
        <div className="long-detail"><dt>Note ID in file</dt><dd><code>{note.noteId}</code></dd></div>
        {note.claimedFaucetId && <div className="long-detail"><dt>Issuer stated in file (unverified)</dt><dd><code>{note.claimedFaucetId}</code></dd></div>}
      </dl>
      <label>Expected token issuer
        <input value={expectedIssuer} onChange={event => setExpectedIssuer(event.target.value)} placeholder="0x… or mtst1…" autoComplete="off" required disabled={busy} />
        <small>Confirm this ID with the sender. Import verifies the note against this issuer.</small>
      </label>
      <button className="button primary" disabled={busy || !expectedIssuer.trim()}>{busy ? 'Checking the note…' : 'Verify and import'}</button>
    </>}
    {(fileError || error) && <ErrorMessage>{fileError || error}</ErrorMessage>}
  </form>;
}

const service = (url: string) => new URL(url).origin;

function NoteTransportDetails() {
  return <div className="long-detail"><dt>Note Transport</dt><dd>{service(midenConfig.noteTransportUrl)} stores the note without encryption.
    Anyone can read its amount, token, sender and recipient there. Only the recipient can claim it.</dd></div>;
}

const deliveryKey = (noteId: string) => `gotty:delivered-notes/v1/${noteId}`;

/** Remember in this browser when Note Transport took a note. The delivery counts even if this cannot be saved. */
export function saveDelivery(noteId: string) {
  try { localStorage.setItem(deliveryKey(noteId), new Date().toISOString()); } catch { /* The row offers Deliver note again. */ }
}

export function deliveredAt(noteId: string) {
  try { return localStorage.getItem(deliveryKey(noteId)); } catch { return null; }
}

const claimKey = (noteId: string) => `gotty:claimed-notes/v1/${noteId}`;
// A claim is final. This page also remembers it, in case the browser blocks storage.
const claims = new Set<string>();

function saveClaim(noteId: string) {
  claims.add(noteId);
  try { localStorage.setItem(claimKey(noteId), 'true'); } catch { /* The next visit asks again. */ }
}

export function isClaimed(noteId: string) {
  try { return claims.has(noteId) || localStorage.getItem(claimKey(noteId)) !== null; } catch { return false; }
}

/** Look for claims of the private payments on screen when nothing else is open, and when the user returns to the page. */
export function useClaimChecks(wallet: MidenSession<ProvingMode>, payments: { nonce: number; noteId: string }[], paused: boolean) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const cursor = useRef<{ wallet: MidenSession<ProvingMode>; noteId: string }>(undefined);
  const shown = JSON.stringify(payments);
  useEffect(() => {
    if (paused) return;
    const life = new AbortController();
    const signal = AbortSignal.any([life.signal, wallet.signal]);
    let checking = false;
    async function check() {
      if (signal.aborted || checking || document.visibilityState === 'hidden') return;
      checking = true;
      try {
        // Keep Guardian reads bounded and rotate the starting point on each visit.
        const last = cursor.current;
        const start = last?.wallet === wallet ? payments.findIndex(item => item.noteId === last.noteId) + 1 : 0;
        let attempts = 0;
        for (let i = 0; i < payments.length && attempts < 10 && !signal.aborted; i++) {
          const { nonce, noteId } = payments[(start + i) % payments.length];
          if (isClaimed(noteId)) continue;
          attempts++;
          try {
            if (!await wallet.isPrivateNoteClaimed({ nonce, noteId, signal }) || signal.aborted) continue;
            saveClaim(noteId);
            redraw();
          } catch { /* Leave this note available for the next round. */ }
          finally { if (!signal.aborted) cursor.current = { wallet, noteId }; }
        }
      } finally { checking = false; }
    }
    const requestCheck = () => void check();
    requestCheck();
    window.addEventListener('focus', requestCheck, { signal });
    document.addEventListener('visibilitychange', requestCheck, { signal });
    return () => life.abort();
  }, [wallet, shown, paused]);
}

/** Ask before the details of an earlier payment reach Note Transport. */
export function DeliveryDialog({ recipientId, busy, error, delivered, accept, close }: {
  recipientId?: string; busy: boolean; error?: string; delivered?: string; accept: () => void; close: () => void;
}) {
  return <Modal title="Deliver private note" onClose={busy ? undefined : close}>
    <dl className="review-details">
      <div className="long-detail"><dt>Recipient</dt><dd><code>{recipientId}</code></dd></div>
      <NoteTransportDetails />
    </dl>
    {error && <ErrorMessage>{error}</ErrorMessage>}
    <p className="muted" role="status">{delivered ?? 'This does not send the payment again.'}</p>
    <div className="modal-actions"><button className="button secondary" disabled={busy} onClick={close}>{delivered ? 'Close' : 'Cancel'}</button>
      {!delivered && <button className="button primary" disabled={busy} onClick={accept}>{busy ? 'Delivering…' : 'Deliver note'}</button>}</div>
  </Modal>;
}

export function DisclosureDialog({ data, accept, cancel }: {
  data: PrivateNoteDisclosure<ProvingMode>; accept: (deliver: boolean) => void; cancel: () => void;
}) {
  const [deliver, setDeliver] = useState(true);
  return <Modal title={data.action === 'send' ? 'Prepare private payment' : 'Prepare private claim'} onClose={cancel}>
    <dl className="review-details">
      <div><dt>Amount</dt><dd>{amountText(data.amount, data.faucetId)}</dd></div>
      <div className="long-detail"><dt>Token issuer</dt><dd><code>{data.faucetId}</code></dd></div>
      {data.action === 'claim' && data.noteId && <div className="long-detail"><dt>Note ID</dt><dd><code>{data.noteId}</code></dd></div>}
      <div className="long-detail"><dt>Recipient</dt><dd><code>{data.recipientId}</code></dd></div>
      <div className="long-detail"><dt>Guardian</dt><dd>{service(data.guardian.url)} receives {data.guardian.receives === 'full-input-note'
        ? 'the full private note you are claiming' : 'the payment details and note salt'} when you approve a new proposal.</dd></div>
      <div className="long-detail"><ProverDetails prover={data.prover} /></div>
      <div className="long-detail"><dt>Miden RPC</dt><dd>{service(data.rpc.url)} receives tracked account IDs and note tags during sync, and nullifier prefixes to check whether notes were claimed. It can see the {data.rpc.noteLookup === 'output-note-id' ? 'output note ID' : 'input note ID when needed'} and receives the proven transaction.</dd></div>
      <div className="long-detail"><dt>Validators</dt><dd>The validator set can decrypt the transaction inputs submitted through Miden RPC.</dd></div>
      {data.action === 'send' && <NoteTransportDetails />}
    </dl>
    {data.action === 'send' && <label className="checkbox"><input type="checkbox" checked={deliver} onChange={event => setDeliver(event.target.checked)} />
      Deliver the note through Note Transport when the payment confirms</label>}
    <div className="modal-actions"><button className="button secondary" onClick={cancel}>Cancel</button>
      <button className="button primary" onClick={() => accept(deliver)}>Continue to review</button></div>
  </Modal>;
}
