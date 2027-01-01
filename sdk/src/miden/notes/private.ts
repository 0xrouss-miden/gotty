import {
  AccountId, InputNote, InputNoteState, Note, NoteDetails, NoteFile, NoteId, NoteMetadata, NoteScript, NoteTag, NoteType, Word,
  type FetchedNote, type MidenClient, type NoteAssets, type NoteInclusionProof, type RpcClient,
} from '@miden-sdk/miden-sdk';
import { noteToBase64 } from '@openzeppelin/miden-multisig-client';
import { whileActive } from '../../lifetime.ts';
import { recordScope } from '../deployment.ts';
import type { MidenNetworkName } from '../network.ts';
import { accountId, assetId, isMidenDecodeError } from '../address.ts';
import { validateAmount } from '../amount.ts';
import { PilotError, PrivateClaimUnavailableError } from '../errors.ts';
import { matchesSerializedBytes, noteAssetCount, nativeHandleScope, withNativeHandles, type OwnNativeHandle } from '../native-handles.ts';
import type { FungibleAmount, NonFungibleAsset } from '../account/types.ts';
import { hasSpend, type SpendRpc } from './spend.ts';
import { isBlock } from '../operation-recovery/handle.ts';
import type { PrivateInboxNote } from './inbox.ts';
import { storedNoteStatus } from './stored.ts';
import type {
  PrivateClaimDisclosure, PrivateFungibleClaimOptions, PrivateNonFungibleClaimOptions, PrivateNoteFile, PrivateNoteImport,
} from './types.ts';
import type { ProvingMode, ProvingServices } from '../proving/policy.ts';

/** The payment bytes or requested terms are demonstrably invalid without consulting a service. */
export class InvalidPrivatePaymentInput extends PilotError {}

function paymentSource(bytes: Uint8Array, own: OwnNativeHandle, allowBareNote: boolean) {
  // Protocol 0.19 serializes a Note starting with the u8 metadata version 1. A v1 NoteFile
  // starts with protobuf field 1, wire type 2 (0x0a). 0x01 is not a valid protobuf field key.
  if (allowBareNote && bytes[0] === 1) {
    const full = own(Note.deserialize(bytes));
    return { file: undefined, full, details: full, encoding: full };
  }
  const file = own(NoteFile.deserialize(bytes));
  const full = file.note();
  const details = full ?? file.noteDetails();
  if (!details) throw new InvalidPrivatePaymentInput('The file has no private payment details.');
  own(details);
  return { file, full, details, encoding: file };
}

function readPrivateP2id<T extends object>(
  bytes: Uint8Array, expectedNoteId: string, recipientId: string, exact: boolean, readAssets: (assets: NoteAssets, own: OwnNativeHandle) => T,
) {
  return withNativeHandles(own => {
    let source: ReturnType<typeof paymentSource>, id: NoteId;
    try {
      source = paymentSource(bytes, own, exact);
      id = own(NoteId.fromHex(expectedNoteId));
    } catch (error) {
      if (!isMidenDecodeError(error, 'notefile deserialization failed', 'failed to deserialize miden_protocol::note::Note',
        'error instantiating NoteId from hex')) throw error;
      throw new InvalidPrivatePaymentInput('Supply the original Miden private payment bytes and note ID.');
    }
    const noteId = id.toString();
    if (exact && (expectedNoteId.toLowerCase() !== noteId || !matchesSerializedBytes(source.encoding, bytes))) {
      throw new InvalidPrivatePaymentInput('The note ID or supplied bytes differ from their canonical encoding.');
    }
    return privatePayment(source, noteId, recipientId, exact, readAssets, own);
  });
}

function privatePayment<T extends object>(
  { file, full, details }: { file?: NoteFile; full?: Note; details: Note | NoteDetails },
  noteId: string, recipientId: string, exact: boolean, readAssets: (assets: NoteAssets, own: OwnNativeHandle) => T, own: OwnNativeHandle,
) {
  const account = own(AccountId.fromHex(recipientId));
  const recipient = own(details.recipient());
  const storage = own(recipient.storage()).items().map(own);
  if (own(own(recipient.script()).root()).toHex() !== own(own(NoteScript.p2id()).root()).toHex() || storage.length !== 4 ||
      storage[0].asInt() !== own(account.suffix()).asInt() || storage[1].asInt() !== own(account.prefix()).asInt()) {
    throw new InvalidPrivatePaymentInput('This private P2ID note does not target the selected account.');
  }
  const terms = readAssets(own(details.assets()), own);
  const tag = own(NoteTag.withAccountTarget(account)).asU32();
  let senderId: string | undefined;
  if (full) {
    const metadata = own(full.metadata());
    if (own(full.id()).toString() !== noteId || metadata.noteType() !== NoteType.Private ||
        own(metadata.tag()).asU32() !== tag || full.attachments().map(own).length) {
      throw new InvalidPrivatePaymentInput('The private note ID, tag or metadata does not match the payment.');
    }
    senderId = own(metadata.sender()).toString();
  } else {
    const fileTag = file?.noteTag();
    const hint = fileTag ? own(fileTag).asU32() : undefined;
    // The generic Expected export uses a zero hint. The committed note still requires the target tag.
    const unspecifiedHint = hint === undefined || hint === 0;
    if (hint !== tag && (!exact || !unspecifiedHint)) throw new InvalidPrivatePaymentInput('The private note tag does not match the payment.');
  }
  return Object.freeze({ noteId, recipientId, senderId, ...terms });
}

function fungibles(noteAssets: NoteAssets, own: OwnNativeHandle) {
  return Object.freeze(noteAssets.fungibleAssets().map(own).map(asset =>
    Object.freeze({ faucetId: own(asset.faucetId()).toString(), amount: asset.amount() })));
}

function readPayment(bytes: Uint8Array, noteId: string, recipientId: string, expected: string | ReadonlyMap<string, bigint>) {
  return readPrivateP2id(bytes, noteId, recipientId, typeof expected !== 'string', (noteAssets, own) => {
    const assets = fungibles(noteAssets, own);
    const matches = typeof expected === 'string'
      ? assets.length === 1 && assets[0].faucetId === expected
      : assets.length === expected.size && new Set(assets.map(asset => asset.faucetId)).size === assets.length &&
        assets.every(asset => expected.get(asset.faucetId) === asset.amount);
    if (!matches || noteAssetCount(noteAssets) !== assets.length || assets.some(asset => asset.amount <= 0n)) {
      throw new InvalidPrivatePaymentInput('The private payment must contain exactly the expected fungible assets and amounts.');
    }
    return { assets };
  });
}

export function checkPrivateClaimFileSize(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > 64 * 1024) {
    throw new InvalidPrivatePaymentInput('Choose a nonempty private note file of at most 64 KiB.');
  }
}

/** Read one private P2ID locally. An Expected file acquires its sender and canonical ID upon inclusion. */
export function inspectPrivateClaim(bytes: Uint8Array, noteId: string, recipientId: string, faucetId: string, amount: bigint) {
  const { assets, ...note } = inspectPrivateFungibleClaim(bytes, noteId, recipientId, [{ faucetId, amount }]);
  return Object.freeze({ ...note, ...assets[0] });
}

/** Snapshot exact base units per issuer and preserve the order chosen for the private P2ID. */
export function canonicalFungibles(assets: readonly FungibleAmount[], network?: MidenNetworkName): readonly FungibleAmount[] {
  if (!Array.isArray(assets) || assets.length < 1 || assets.length > 16) {
    throw new InvalidPrivatePaymentInput('Supply between one and sixteen fungible assets for this note.');
  }
  const issuers = new Set<string>();
  const canonical: FungibleAmount[] = [];
  for (const asset of assets) {
    const faucetId = assetId(asset?.faucetId, network);
    if (issuers.has(faucetId)) throw new InvalidPrivatePaymentInput('Each fungible issuer must appear exactly once.');
    issuers.add(faucetId);
    canonical.push(Object.freeze({ faucetId, amount: validateAmount(asset.amount) }));
  }
  return Object.freeze(canonical);
}

function checkSuppliedNote(bytes: Uint8Array, noteId: string) {
  checkPrivateClaimFileSize(bytes);
  if (typeof noteId !== 'string' || noteId.length !== 66 || !/^0x[0-9a-f]{64}$/i.test(noteId)) {
    throw new InvalidPrivatePaymentInput('Supply the original 32-byte private note ID.');
  }
}

/** A recipient matches terms by issuer. A sender's saved descriptor also records the committed order. */
export function inspectPrivateFungibleClaim(bytes: Uint8Array, noteId: string, recipientId: string,
  expectedAssets: readonly FungibleAmount[], order: 'any' | 'original' = 'any', network?: MidenNetworkName) {
  checkSuppliedNote(bytes, noteId);
  const listed = canonicalFungibles(expectedAssets, network);
  const expected = new Map(listed.map(({ faucetId, amount }) => [faucetId, amount]));
  const note = readPayment(bytes, noteId, accountId(recipientId, network), expected);
  if (order === 'original' && listed.some((asset, index) => asset.faucetId !== note.assets[index].faucetId)) {
    throw new InvalidPrivatePaymentInput('The asset order in the backup differs from the original payment note.');
  }
  return note;
}

function nonFungible(assets: NoteAssets, own: OwnNativeHandle) {
  const [item] = assets.nonFungibleAssets().map(own);
  if (!item || noteAssetCount(assets) !== 1) {
    throw new InvalidPrivatePaymentInput('The private note must contain exactly one standard non-fungible asset.');
  }
  const issuer = own(item.faucetId());
  // AccountId v1 embeds the immutable asset callback flag in bit 5 of the issuer prefix.
  if ((own(issuer.prefix()).asInt() & (1n << 5n)) !== 0n) {
    throw new InvalidPrivatePaymentInput('This asset requires an issuer transfer callback. Choose a standard asset without callbacks.');
  }
  return Object.freeze({ issuerId: issuer.toString(), vaultKey: own(item.vaultKey()).toHex(), value: own(item.intoWord()).toHex() });
}

/** Inspect one standard asset before the user decides whether the wallet may look up this private note. */
export function inspectPrivateNonFungibleClaim(bytes: Uint8Array, noteId: string, recipientId: string, expected: NonFungibleAsset, network?: MidenNetworkName) {
  checkSuppliedNote(bytes, noteId);
  const { issuerId: suppliedIssuer, vaultKey, value } = expected ?? {};
  const isWord = (text: unknown): text is string => typeof text === 'string' && text.length === 66 && /^0x[0-9a-f]{64}$/i.test(text);
  if (!isWord(vaultKey) || !isWord(value)) {
    throw new InvalidPrivatePaymentInput('Supply the expected non-fungible asset’s complete vault key and value as 32-byte hex words.');
  }
  const issuerId = assetId(suppliedIssuer, network);
  return readPrivateP2id(bytes, noteId, accountId(recipientId, network), true, (assets, own) => {
    const asset = nonFungible(assets, own);
    if (asset.issuerId !== issuerId || asset.vaultKey !== vaultKey.toLowerCase() || asset.value !== value.toLowerCase()) {
      throw new InvalidPrivatePaymentInput('The non-fungible asset differs from the expected issuer, vault key or value.');
    }
    return { asset };
  });
}

function inboxAssets(noteAssets: NoteAssets, own: OwnNativeHandle) {
  const assets = fungibles(noteAssets, own);
  if (!assets.length) return { kind: 'nonFungible' as const, asset: nonFungible(noteAssets, own) };
  if (assets.length !== noteAssetCount(noteAssets) || assets.length > 16 || assets.some(asset => asset.amount <= 0n) ||
      new Set(assets.map(asset => asset.faucetId)).size !== assets.length) {
    throw new InvalidPrivatePaymentInput('Unsupported private payment assets.');
  }
  return { kind: 'fungible' as const, assets };
}

/** Only explicit reads return note bytes. A claim will still check the RPC proof and current spend status. */
export async function listPrivatePayments(client: MidenClient, recipientId: string, signal: AbortSignal, network?: MidenNetworkName): Promise<readonly PrivateInboxNote[]> {
  signal.throwIfAborted();
  (await client.sync()).free?.();
  signal.throwIfAborted();
  const records = await client.notes.listAvailable({ account: recipientId });
  return withNativeHandles(own => {
    records.forEach(own);
    signal.throwIfAborted();
    return Object.freeze(records.flatMap(record => withNativeHandles<PrivateInboxNote[]>(keep => {
      if (!record.isAuthenticated() || record.isConsumed() || record.isInclusionPending() || record.state() === InputNoteState.Invalid) return [];
      const metadata = record.metadata();
      if (!metadata || keep(metadata).noteType() !== NoteType.Private) return [];
      const id = record.id();
      if (!id) return [];
      const noteId = keep(id).toString(), full = keep(record.toNote());
      try {
        const payment = privatePayment({ full, details: full }, noteId, recipientId, true, inboxAssets, keep);
        if (!payment.senderId || payment.senderId !== keep(metadata.sender()).toString()) return [];
        const noteBytes = Uint8Array.from(full.serialize());
        checkPrivateClaimFileSize(noteBytes);
        return [Object.freeze({ ...recordScope(network), ...payment, senderId: payment.senderId, noteBytes })];
      } catch (error) {
        if (error instanceof InvalidPrivatePaymentInput) return [];
        throw error;
      }
    })));
  });
}

function noteWithMetadata(details: Note | NoteDetails, metadata: NoteMetadata, own: OwnNativeHandle) {
  return own(new Note(own(details.assets()), metadata, own(details.recipient())));
}

/** An Expected P2ID contains its details. The selected sender and target supply its standard metadata. */
export function expectedPrivatePaymentNote(details: Note | NoteDetails, recipientId: string, senderId: string, own: OwnNativeHandle): Note {
  const tag = own(NoteTag.withAccountTarget(own(AccountId.fromHex(recipientId))));
  const metadata = own(new NoteMetadata(own(AccountId.fromHex(senderId)), NoteType.Private, tag));
  return noteWithMetadata(details, metadata, own);
}

/** The portable file of an output that a recipient can import before or after its inclusion. */
export function expectedNoteFile(note: Note, boundBlock: number, own: OwnNativeHandle): NoteFile {
  const details = own(new NoteDetails(own(note.assets()), own(note.recipient())));
  return own(NoteFile.fromExpectedNote(details, own(own(note.metadata()).tag()), boundBlock));
}

/** Rebuild an Expected payout with the creator shown in the host's approval sheet. */
export function matchesExpectedClaimSender(bytes: Uint8Array, noteId: string, recipientId: string, senderId: string): boolean {
  return withNativeHandles(own => {
    const { details } = paymentSource(bytes, own, false);
    const note = expectedPrivatePaymentNote(details, recipientId, senderId, own);
    return own(note.id()).toString() === noteId;
  });
}

function includedNote(bytes: Uint8Array, noteId: string, recipientId: string, fetched: FetchedNote, own: OwnNativeHandle, allowBareNote: boolean) {
  const metadata = own(fetched.metadata);
  const targetTag = own(NoteTag.withAccountTarget(own(AccountId.fromHex(recipientId)))).asU32();
  if (own(fetched.noteId).toString() !== noteId || metadata.noteType() !== NoteType.Private ||
      own(metadata.tag()).asU32() !== targetTag || fetched.attachments.map(own).length) {
    throw new PilotError('The on-chain note does not match this private payment.');
  }
  const { file, full, details } = paymentSource(bytes, own, allowBareNote);
  const committed = noteWithMetadata(details, metadata, own);
  if (own(committed.id()).toString() !== noteId || (full && own(full.id()).toString() !== noteId)) {
    // GetNotesById supplies private metadata separately from the proven ID. This mismatch cannot identify which input is wrong.
    throw new PilotError('The supplied note does not match the on-chain commitment.');
  }
  // A bare or authenticated Note carries its original creator. Only Expected needs the RPC metadata to form a Note.
  return { note: full ?? committed, file };
}

type PaymentRpc = Pick<RpcClient, 'getNotesById' | 'getBlockHeaderByNumber'>;
type PaymentInput = Pick<PrivateNoteFile, 'noteId' | 'recipientId' | 'bytes'>;

/** Authenticate before touching the store or sending the note to its recipient. */
async function confirmedPayment(
  rpc: PaymentRpc, { noteId, recipientId, bytes }: PaymentInput, own: OwnNativeHandle, check: () => void, allowBareNote = false,
) {
  // The browser RPC takes ownership of the NoteId wrappers in the array.
  const records = (await rpc.getNotesById([NoteId.fromHex(noteId)])).map(own);
  check();
  if (records.length > 1) throw new PilotError('Miden returned multiple notes for the private payment.');
  const [fetched] = records;
  if (!fetched) return;
  const { note, file } = includedNote(bytes, noteId, recipientId, fetched, own, allowBareNote);
  const proof = own(fetched.inclusionProof);
  const inclusion = await verifyPrivateInclusion(rpc, noteId, proof, file, check);
  return { note, proof, inclusion, recipientId };
}

export async function importPrivateP2id(
  client: MidenClient, rpc: PaymentRpc, recipientId: string, faucetId: string,
  bytes: Uint8Array, expectedNoteId: string, signal: AbortSignal,
): Promise<PrivateNoteImport> {
  const { noteId } = readPayment(bytes, expectedNoteId, recipientId, faucetId);
  const scope = nativeHandleScope(), { own } = scope;
  try {
    signal.throwIfAborted();
    const confirmed = await confirmedPayment(rpc, { noteId, recipientId, bytes }, own, () => signal.throwIfAborted());
    signal.throwIfAborted();
    if (!confirmed) return { noteId, status: 'awaiting-inclusion' };
    return await storeAuthenticatedNote(client, confirmed.note, confirmed.proof, signal);
  } finally { scope.close(); }
}

/** Hand an included note to its recipient through Note Transport, which keeps one copy of each note ID. */
export async function relayPrivateNote(
  notes: Pick<MidenClient['notes'], 'sendPrivate'>, rpc: PaymentRpc, payment: PaymentInput, check: () => void,
): Promise<boolean> {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const confirmed = await confirmedPayment(rpc, payment, own, check);
    check();
    if (!confirmed) return false;
    await notes.sendPrivate({ note: confirmed.note, to: confirmed.recipientId, inclusionProof: confirmed.proof });
    return true;
  } finally { scope.close(); }
}

/** Look for the claim of a sent note. The node receives a prefix of its nullifier, not its ID. */
export async function findPrivateClaim(
  rpc: SpendRpc, { senderId, recipientId, bytes }: Pick<PrivateNoteFile, 'senderId' | 'recipientId' | 'bytes'>, check: () => void,
): Promise<boolean> {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const { details, file } = paymentSource(bytes, own, false);
    const nullifier = own(expectedPrivatePaymentNote(details, recipientId, senderId, own).nullifier());
    // The signed reference block precedes funding. Keep the private prefix lookup
    // from zero so an inconsistent earlier spend is detected, not treated as absent.
    const anchor = file?.afterBlockNum();
    if (!isBlock(anchor)) throw new PilotError('The sent note is missing its funding anchor.');
    return await hasSpend(rpc, nullifier, anchor + 1, check, 0);
  } finally { scope.close(); }
}

type ClaimRpc = PaymentRpc & SpendRpc;
export type VerifiedClaimInput = {
  noteId: string; senderId: string; nullifier: string; inclusion: { block: number; index: number }; serializedNote: string;
};

export async function checkClaimUnspent(rpc: SpendRpc, input: VerifiedClaimInput, signal: AbortSignal) {
  signal.throwIfAborted();
  const nullifier = Word.fromHex(input.nullifier);
  try {
    const { block } = input.inclusion;
    if (await hasSpend(rpc, nullifier, block, () => signal.throwIfAborted())) {
      throw new PrivateClaimUnavailableError('consumed', input.noteId);
    }
  } finally { nullifier.free?.(); }
}

export function authenticatePrivateClaim<Mode extends ProvingMode>(client: MidenClient, rpc: ClaimRpc, network: ProvingServices<Mode>,
  noteBytes: Uint8Array, payment: ReturnType<typeof inspectPrivateFungibleClaim>,
  confirmDisclosure: PrivateFungibleClaimOptions<Mode>['confirmDisclosure'], signal: AbortSignal) {
  return authenticateInput(client, rpc, network, noteBytes, payment, { assets: payment.assets }, confirmDisclosure, signal);
}

export function authenticatePrivateNonFungibleClaim<Mode extends ProvingMode>(client: MidenClient, rpc: ClaimRpc, network: ProvingServices<Mode>,
  noteBytes: Uint8Array, payment: ReturnType<typeof inspectPrivateNonFungibleClaim>,
  confirmDisclosure: PrivateNonFungibleClaimOptions<Mode>['confirmDisclosure'], signal: AbortSignal) {
  return authenticateInput(client, rpc, network, noteBytes, payment, { asset: payment.asset }, confirmDisclosure, signal);
}

async function authenticateInput<Mode extends ProvingMode, T extends { assets: readonly FungibleAmount[] } | { asset: NonFungibleAsset }>(
  client: MidenClient, rpc: ClaimRpc, network: ProvingServices<Mode>, noteBytes: Uint8Array,
  { noteId, recipientId }: { noteId: string; recipientId: string }, terms: T,
  confirmDisclosure: (details: Omit<PrivateClaimDisclosure<Mode>, 'faucetId' | 'amount'> & T, signal: AbortSignal) => boolean | Promise<boolean>,
  signal: AbortSignal,
): Promise<VerifiedClaimInput> {
  signal.throwIfAborted();
  const disclosure: Omit<PrivateClaimDisclosure<Mode>, 'faucetId' | 'amount'> = {
    ...recordScope(network.network), action: 'claim', accountId: recipientId, recipientId, noteId,
    guardian: { url: network.guardianUrl, receives: 'full-input-note' },
    rpc: { url: network.rpcUrl, receives: 'sync-queries-and-proven-transaction', noteLookup: 'input-note-id' },
    prover: { ...network.prover }, validators: { receives: 'transaction-inputs' },
  };
  if (typeof confirmDisclosure !== 'function' || await whileActive(signal, () => confirmDisclosure({ ...disclosure, ...terms }, signal)) !== true) {
    throw new PilotError('Permission is required before looking up this private note.');
  }
  await network.verifyNetwork?.(signal);
  signal.throwIfAborted();
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const confirmed = await confirmedPayment(rpc, { noteId, recipientId, bytes: noteBytes }, own, () => signal.throwIfAborted(), true);
    signal.throwIfAborted();
    if (!confirmed) throw new PrivateClaimUnavailableError('awaiting-inclusion', noteId);
    const { note, proof, inclusion } = confirmed;
    const input = { noteId, senderId: own(own(note.metadata()).sender()).toString(), nullifier: own(note.nullifier()).toHex(),
      inclusion, serializedNote: noteToBase64(note) };
    await checkClaimUnspent(rpc, input, signal);
    const imported = await storeAuthenticatedNote(client, note, proof, signal);
    signal.throwIfAborted();
    if (imported.status === 'consumed') throw new PrivateClaimUnavailableError('consumed', noteId);
    return input;
  } finally { scope.close(); }
}

/** Authenticate both the RPC proof and any proof carried by the file against the same block. */
export async function verifyPrivateInclusion(
  rpc: Pick<RpcClient, 'getBlockHeaderByNumber'>, noteId: string, proof: NoteInclusionProof, file: NoteFile | undefined, check: () => void,
) {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const location = own(proof.location());
    const inclusion = { block: location.blockNum(), index: location.blockNoteTreeIndex() };
    const header = own(await rpc.getBlockHeaderByNumber(inclusion.block));
    check();
    const root = own(header.noteRoot()), leaf = own(Word.fromHex(noteId));
    if (header.blockNum() !== inclusion.block || !own(proof.notePath()).verify(BigInt(inclusion.index), leaf, root)) {
      throw new PilotError('The private note has no inclusion proof in its Miden block.');
    }
    const supplied = file?.inclusionProof();
    if (supplied) {
      const position = own(own(supplied).location());
      if (position.blockNum() !== inclusion.block || position.blockNoteTreeIndex() !== inclusion.index ||
          !own(supplied.notePath()).verify(BigInt(inclusion.index), leaf, root)) {
        throw new PilotError('The file’s inclusion proof differs from the committed private note.');
      }
    }
    return inclusion;
  } finally { scope.close(); }
}

/** Import using the on-chain inclusion proof and check the local client's resulting state. */
export async function storeAuthenticatedNote(
  client: MidenClient, note: Note, proof: NoteInclusionProof, signal: AbortSignal,
): Promise<PrivateNoteImport> {
  const scope = nativeHandleScope(), { own } = scope;
  try {
    const noteId = own(note.id()).toString();
    signal.throwIfAborted();
    (await client.syncChain()).free?.();
    signal.throwIfAborted();
    const previous = await client.notes.get(noteId);
    if (previous) own(previous);
    signal.throwIfAborted();
    const status = storedNoteStatus(previous, noteId);
    if (status) return { noteId, status };
    // From Miden 0.19 the browser borrows the file. Keep it alive through the import.
    const file = own(NoteFile.fromInputNote(own(InputNote.authenticated(note, proof))));
    const imported = await client.notes.import(file);
    signal.throwIfAborted();
    if (imported !== noteId) throw new PilotError('Miden imported a different note ID.');
    (await client.syncChain()).free?.();
    signal.throwIfAborted();
    const record = await client.notes.get(noteId);
    if (record) own(record);
    signal.throwIfAborted();
    const final = storedNoteStatus(record, noteId);
    if (!final) throw new PilotError('Miden could not authenticate this note. Retry with the original file and note ID.');
    return { noteId, status: final };
  } finally { scope.close(); }
}
