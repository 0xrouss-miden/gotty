import { useEffect, useRef, useState } from 'react';
import { PilotError, type PrivateNoteDisclosure, type ProvingMode } from '@gotty/miden';
import { ProverDetails } from '../../../examples/shared/Proving.tsx';
import { amountText } from '../assets.ts';
import { ErrorMessage, Modal } from './shared.tsx';

const maxFileSize = 8 * 1024 * 1024;
export const noteFilename = (id: string) => `miden-note-${id}.json`;

export function noteDocument(noteId: string, bytes: Uint8Array, faucetId: string) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const file = new Blob([JSON.stringify({ version: 1, noteId, faucetId, bytes: btoa(binary) })], { type: 'application/json' });
  if (file.size > maxFileSize) throw new PilotError('The private note exceeds the demo’s 8 MiB file limit.');
  return file;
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

interface SaveHandle { createWritable(): Promise<FileSystemWritableFileStream> }

export function chooseNoteFile(noteId: string): Promise<SaveHandle> | undefined {
  const browser = window as Window & { showSaveFilePicker?: (options: {
    suggestedName: string; types: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<SaveHandle> };
  return browser.showSaveFilePicker?.({ suggestedName: noteFilename(noteId),
    types: [{ description: 'Miden private note', accept: { 'application/json': ['.json'] } }] });
}

export async function writeNoteFile(handle: SaveHandle, document: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  const stream = await handle.createWritable();
  try {
    signal.throwIfAborted();
    await stream.write(document);
    signal.throwIfAborted();
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => undefined);
    throw error;
  }
}

export function DisclosureDialog({ data, accept, cancel }: {
  data: PrivateNoteDisclosure<ProvingMode>; accept: () => void; cancel: () => void;
}) {
  const service = (url: string) => new URL(url).origin;
  return <Modal title={data.action === 'send' ? 'Prepare private payment' : 'Prepare private claim'} onClose={cancel}>
    <dl className="review-details">
      <div><dt>Amount</dt><dd>{amountText(data.amount, data.faucetId)}</dd></div>
      <div className="long-detail"><dt>Token issuer</dt><dd><code>{data.faucetId}</code></dd></div>
      {data.action === 'claim' && data.noteId && <div className="long-detail"><dt>Note ID</dt><dd><code>{data.noteId}</code></dd></div>}
      <div className="long-detail"><dt>Recipient</dt><dd><code>{data.recipientId}</code></dd></div>
      <div className="long-detail"><dt>Guardian</dt><dd>{service(data.guardian.url)} receives {data.guardian.receives === 'full-input-note'
        ? 'the full private note you are claiming' : 'the payment details and note salt'} when you approve a new proposal.</dd></div>
      <div className="long-detail"><ProverDetails prover={data.prover} /></div>
      <div className="long-detail"><dt>Miden RPC</dt><dd>{service(data.rpc.url)} receives tracked account IDs, note tags and nullifier prefixes during sync. It can see the {data.rpc.noteLookup === 'output-note-id' ? 'output note ID' : 'input note ID when needed'} and receives the proven transaction.</dd></div>
      <div className="long-detail"><dt>Validators</dt><dd>The validator set can decrypt the transaction inputs submitted through Miden RPC.</dd></div>
    </dl>
    <div className="modal-actions"><button className="button secondary" onClick={cancel}>Cancel</button>
      <button className="button primary" onClick={accept}>Continue to review</button></div>
  </Modal>;
}

export function VerifyDownloadDialog({ document, noteId, finish, cancel }: {
  document: Blob; noteId: string; finish: () => void; cancel: () => void;
}) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const objectUrl = URL.createObjectURL(document);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [document]);
  async function verify(file: File) {
    try {
      if (file.size !== document.size) throw new Error();
      const expected = new Uint8Array(await document.arrayBuffer());
      const actual = new Uint8Array(await file.arrayBuffer());
      if (!expected.every((byte, index) => byte === actual[index])) throw new Error();
      finish();
    } catch { setError('Choose the downloaded file that matches this payment.'); }
  }
  return <Modal title="Save your private note" onClose={cancel}>
    <p>Download the file for your recipient, then select that copy to verify it before signing.</p>
    <div className="form-stack">
      {url && <a className="button secondary" download={noteFilename(noteId)} href={url}>Download note file</a>}
      <label>Verify saved file<input type="file" accept=".json,application/json" onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) void verify(file);
      }} /></label>
      {error && <ErrorMessage>{error}</ErrorMessage>}
    </div>
  </Modal>;
}
