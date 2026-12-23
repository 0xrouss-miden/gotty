import { InputNoteState, type InputNoteRecord } from '@miden-sdk/miden-sdk';
import { AccountConflictError, PilotError } from '../errors.ts';
import { withNativeHandles } from '../native-handles.ts';

/** Expected records can lack an ID. A pending spend can still carry a valid inclusion proof. */
export function storedNoteStatus(record: InputNoteRecord | null, noteId: string): 'imported' | 'consumed' | undefined {
  if (!record) return;
  const id = record.id();
  if (id && withNativeHandles(own => own(id).toString()) !== noteId) throw new PilotError('Miden returned a different note ID.');
  if (record.isProcessing()) throw new AccountConflictError('account_busy');
  if (!id || record.isInclusionPending() || record.state() === InputNoteState.Invalid) return;
  if (record.isConsumed()) return 'consumed';
  if (record.isAuthenticated()) return 'imported';
}
