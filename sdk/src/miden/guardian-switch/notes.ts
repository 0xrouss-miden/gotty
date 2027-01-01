import { InputNoteState, NoteFile, type MidenClient } from '@miden-sdk/miden-sdk';
import { base64 } from '@scure/base';
import { AccountConflictError, PilotError } from '../errors.ts';
import { matchesSerializedBytes, withNativeHandles } from '../native-handles.ts';

function incomplete(): never {
  throw new PilotError('A note could not be preserved. Keep the original account and note backups.');
}

/** Keep proofs for committed inputs and scan hints for expected notes, including SWAP returns without an ID. */
export async function collectNotes(client: MidenClient, check: () => void): Promise<string[]> {
  check();
  const records = await client.notes.list();
  return withNativeHandles(own => {
    records.forEach(own);
    check();
    const files: string[] = [];
    for (const record of records) {
      if (record.isProcessing()) throw new AccountConflictError('account_busy');
      if (record.isConsumed() || record.state() === InputNoteState.Invalid) continue;
      const file = record.recoveryNoteFile();
      if (!file || own(file).detailsCommitment() !== own(record.detailsCommitment()).toHex()) incomplete();
      files.push(base64.encode(Uint8Array.from(file.serialize())));
    }
    return files.sort();
  });
}

function describe(file: NoteFile) {
  return withNativeHandles(own => {
    const details = file.detailsCommitment();
    const id = file.noteId();
    const proof = file.inclusionProof();
    if (proof) own(proof);
    if (!details || (!proof && file.afterBlockNum() === undefined)) incomplete();
    return { details, id: id && own(id).toString(), authenticated: !!proof };
  });
}

export function validateNotes(files: string[]) {
  const unique = new Set<string>();
  for (const encoded of files) {
    if (typeof encoded !== 'string') incomplete();
    const bytes = base64.decode(encoded);
    const file = NoteFile.deserialize(bytes);
    try {
      const { details } = describe(file);
      if (unique.has(details) || !matchesSerializedBytes(file, bytes)) incomplete();
      unique.add(details);
    } finally { file.free?.(); }
  }
}

async function present(client: MidenClient, expected: ReturnType<typeof describe>, check: () => void) {
  check();
  const records = await client.notes.list({ detailsCommitments: [expected.details] });
  return withNativeHandles(own => {
    records.forEach(own);
    check();
    if (!records.length) return false;
    const [record, extra] = records;
    const id = record.id();
    if (id) own(id);
    if (extra || own(record.detailsCommitment()).toHex() !== expected.details || record.state() === InputNoteState.Invalid ||
        (id && expected.id && id.toString() !== expected.id)) incomplete();
    if (record.isProcessing()) throw new AccountConflictError('account_busy');
    return record.isConsumed() || ((!expected.id || !!id) && (!expected.authenticated || record.isAuthenticated()));
  });
}

/** A target Guardian receives the account only. The host retains these files for each fresh local store. */
export async function restoreNotes(client: MidenClient, files: string[], check: () => void) {
  const expected: ReturnType<typeof describe>[] = [];
  for (const encoded of files) {
    check();
    const file = NoteFile.deserialize(base64.decode(encoded));
    try {
      const note = describe(file);
      expected.push(note);
      if (await present(client, note, check)) continue;
      check();
      if (await client.notes.import(file) !== (note.id ?? note.details)) incomplete();
    } finally { file.free?.(); }
  }
  check();
  (await client.syncChain()).free?.();
  check();
  for (const note of expected) if (!await present(client, note, check)) incomplete();
}
