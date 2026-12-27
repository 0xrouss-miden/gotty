import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AccountId, FetchedNote, FungibleAsset, Note, NoteAssets, NoteAttachment, NoteInclusionProof, NoteType,
} from '@miden-sdk/miden-sdk';
import { handles } from '../src/miden/handles.ts';
import { readPublicNotes } from '../src/miden/note-inclusion.ts';
import { issuer, recipient } from './arc-fixture.ts';

function payment(amount: bigint) {
  const faucet = AccountId.fromHex(issuer);
  const assets = new NoteAssets();
  assets.push(new FungibleAsset(faucet, amount));
  return Note.createP2IDNote(faucet, AccountId.fromHex(recipient), assets, NoteType.Public, new NoteAttachment());
}

const expected = payment(1_000_000n);
const other = payment(2_000_000n);
const id = expected.id().toString();
const fetched = (header = expected, body = header) =>
  new FetchedNote(header.id(), header.metadata(), NoteInclusionProof.mockAtBlock(105), body);

async function lookup(rows: () => FetchedNote[], signal = new AbortController().signal) {
  const { keep, close } = handles();
  try {
    const result = await readPublicNotes({
      async getNotesById(ids) {
        assert.deepEqual(ids.map(item => item.toString()), [id]);
        for (const item of ids) item.free?.();
        return rows();
      },
    }, [id], signal, keep);
    return result.map(({ id, block }) => ({ id, block }));
  } finally { close(); }
}

test('a single mint lookup distinguishes a missing note from its exact included public body', async () => {
  assert.deepEqual(await lookup(() => []), []);
  assert.deepEqual(await lookup(() => [fetched()]), [{ id, block: 105 }]);
  await assert.rejects(lookup(() => [fetched(), fetched()]), /Unexpected public/);
  await assert.rejects(lookup(() => [fetched(other)]), /Unexpected public/);
  await assert.rejects(lookup(() => [fetched(expected, other)]), /Invalid public/);
  await assert.rejects(lookup(() => [
    new FetchedNote(expected.id(), expected.metadata(), NoteInclusionProof.mockAtBlock(105)),
  ]), /Invalid public/);
});

test('cancellation stops a pending lookup before using its result', async () => {
  const controller = new AbortController();
  await assert.rejects(lookup(() => {
    controller.abort();
    return [fetched()];
  }, controller.signal), { name: 'AbortError' });
  await assert.rejects(lookup(() => assert.fail('Unexpected RPC read'), controller.signal), { name: 'AbortError' });
});
