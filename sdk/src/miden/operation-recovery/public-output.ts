import {
  AccountId, Felt, FeltArray, FungibleAsset, Note, NoteAssets, NoteMetadata, NoteRecipient, NoteScript, NoteStorage,
  NoteTag, NoteType, Poseidon2, Word, type RpcClient, type TransactionSummary,
} from '@miden-sdk/miden-sdk';
import type { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { summaryApprovalExpirationBlockNum, summarySalt } from '@openzeppelin/miden-multisig-client';
import { recordScope } from '../deployment.ts';
import { withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
import { findPaymentBlock, readOperationDelta } from './chain.ts';
import { reviewPayment } from '../transactions/vault-effects.ts';
import { verifyPaymentAccount } from '../transactions/account-effects.ts';
import { transactionIdFromDelta } from '../transactions/id.ts';
import type { PublicPaymentOutput, PublicPaymentOutputOptions } from './receipts.ts';
import type { OperationHandle } from './types.ts';

type Terms = Pick<PublicPaymentOutputOptions, 'recipientId' | 'faucetId' | 'amount'>;

// The checkout accepts one standard P2ID with one fungible asset and no attachments.
const maxNoteBytes = 64 * 1024;

function expectedPublicNote(summary: TransactionSummary, senderId: string, terms: Terms, own: OwnNativeHandle): Note {
  const sender = own(AccountId.fromHex(senderId));
  const recipient = own(AccountId.fromHex(terms.recipientId));
  const asset = own(new FungibleAsset(own(AccountId.fromHex(terms.faucetId)), terms.amount));
  // Guardian 0.20 transaction/p2id.ts derives the serial from the signed proposal salt and a zero word.
  const salt = own(summarySalt(summary));
  const zero = own(new Word(new BigUint64Array(4)));
  const serial = own(Poseidon2.hashElements(new FeltArray([...salt.toFelts(), ...zero.toFelts()])));
  const storage = own(new NoteStorage(new FeltArray([recipient.suffix(), recipient.prefix(), new Felt(0n), new Felt(0n)])));
  const target = own(new NoteRecipient(serial, own(NoteScript.p2id()), storage));
  const metadata = own(new NoteMetadata(sender, NoteType.Public, own(NoteTag.withAccountTarget(recipient))));
  return own(new Note(own(new NoteAssets([asset])), metadata, target));
}

/** Read the original checkout note from its canonical payment, without looking up a note ID or nullifier. */
export async function publicPaymentOutput(guardian: GuardianHttpClient, rpc: RpcClient, operation: OperationHandle,
  sale: Terms, feeFaucetId: string, check: () => void): Promise<PublicPaymentOutput | null> {
  check();
  const evidence = await readOperationDelta(guardian, operation, (delta, summary, proposalId) => {
    if (proposalId !== operation.proposalId || delta.status.status !== 'canonical' || !delta.newCommitment) return null;
    const approvalExpiresAt = summaryApprovalExpirationBlockNum(summary);
    if (operation.approvalExpiresAt !== undefined && approvalExpiresAt !== operation.approvalExpiresAt) return null;
    const txId = transactionIdFromDelta(delta.nonce, delta.prevCommitment, delta.newCommitment, summary);
    if (txId !== operation.txId) return null;
    return withNativeHandles(own => {
      const expected = expectedPublicNote(summary, operation.accountId, sale, own);
      const noteId = own(expected.id()).toString();
      const outputs = own(summary.outputNotes()).notes().map(own);
      const payment = outputs.find(output => own(output.id()).toString() === noteId);
      if (!payment) return null;
      verifyPaymentAccount(summary, operation.accountId, 'send');
      reviewPayment(summary, { kind: 'send', accountId: operation.accountId, noteId, feeFaucetId,
        faucetId: sale.faucetId, amount: sale.amount });

      // The signed ID authenticates a reduced output. A supplied Full must also have the standard byte encoding.
      const canonical = expected.serialize();
      const full = payment.intoFull();
      const bytes = full ? own(full).serialize() : canonical;
      if (bytes.length > maxNoteBytes || bytes.length !== canonical.length || !bytes.every((byte, i) => byte === canonical[i])) {
        return null;
      }
      return { noteId, txId, bytes: Uint8Array.from(bytes), approvalExpiresAt, boundBlock: own(summary.blockCommitment()).toHex() };
    });
  }, 'ignore');
  check();
  if (!evidence) return null;
  const block = await findPaymentBlock(rpc, operation, evidence, check);
  check();
  return block === null ? null : Object.freeze({ ...recordScope(operation.network), txId: evidence.txId, block, noteId: evidence.noteId, bytes: evidence.bytes });
}
