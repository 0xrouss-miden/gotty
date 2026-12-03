import { Account, AccountId, TransactionSummary, Word, type RpcClient } from '@miden-sdk/miden-sdk';
import type { DeltaObject, GuardianHttpClient, StateObject } from '@openzeppelin/guardian-client';
import { candidateTimeAtOrAfter, guardianTime } from './candidate-time.ts';
import type { CandidateIdentity, ExpiredCandidateInspection } from './candidate-types.ts';
import { matchesNoteFileEncoding, noteHandleScope, withNoteHandles } from './note-file.ts';
import { transactionIdFromDelta } from './transaction-id.ts';
import type { OperationHandle } from './types.ts';

type Locator = Pick<OperationHandle, 'version' | 'network' | 'accountId' | 'guardianCommitment' | 'nonce' | 'proposalId' | 'txId'>;
type CandidateSources = {
  guardian: Pick<GuardianHttpClient, 'getCanonicalNonce' | 'getState' | 'getStateTail' | 'getDelta'>;
  rpc: Pick<RpcClient, 'getAccountProof' | 'getBlockHeaderByNumber' | 'syncTransactions'>;
  checkAccount: (account: Account) => boolean;
  check: () => void;
};

const emptyWord = '0x' + '0'.repeat(64);
// Gotty approvals use a 32-block window. Bound each inspection to 32 RPC pages even
// for a different signed window. A longer interval cannot yield an absence claim.
const pageSize = 128;
const maxWindowBlocks = 32 * pageSize;
const isBlock = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;
const isNonce = (n: number) => Number.isSafeInteger(n) && n >= 0;
const inconclusive = (reason: string): ExpiredCandidateInspection => ({ status: 'inconclusive', reason });
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error('Inconsistent candidate evidence.');
}

function word(value: unknown): string {
  requireEvidence(typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value));
  const canonical = withNoteHandles(own => own(Word.fromHex(value.toLowerCase())).toHex());
  requireEvidence(canonical === value.toLowerCase());
  return canonical;
}

function sameTransition(a: CandidateIdentity, b: CandidateIdentity): boolean {
  return a.version === b.version && a.network === b.network && a.guardianCommitment === b.guardianCommitment &&
    a.accountId === b.accountId && a.nonce === b.nonce && a.proposalId === b.proposalId && a.txId === b.txId &&
    a.prevCommitment === b.prevCommitment && a.newCommitment === b.newCommitment && a.boundBlock === b.boundBlock &&
    a.boundBlockCommitment === b.boundBlockCommitment && a.approvalExpiresAt === b.approvalExpiresAt;
}

export function sameCandidate(a: CandidateIdentity, b: CandidateIdentity): boolean {
  return sameTransition(a, b) && a.candidateTimestamp === b.candidateTimestamp;
}

function readDelta(row: DeltaObject, handle: Locator) {
  requireEvidence(row.accountId === handle.accountId && row.nonce === handle.nonce);
  const { status, timestamp } = row.status;
  requireEvidence(status === 'candidate' || status === 'canonical' || status === 'retained' || status === 'discarded');
  requireEvidence(guardianTime(timestamp) !== null);
  const prevCommitment = word(row.prevCommitment), newCommitment = word(row.newCommitment);
  requireEvidence(prevCommitment !== newCommitment && newCommitment !== emptyWord);
  const bytes = Uint8Array.from(atob(row.deltaPayload.txSummary.data), ch => ch.charCodeAt(0));
  const identity: CandidateIdentity = withNoteHandles(own => {
    const summary = own(TransactionSummary.deserialize(bytes));
    requireEvidence(matchesNoteFileEncoding(summary, bytes));
    const delta = own(summary.accountDelta());
    requireEvidence(own(delta.id()).toString() === handle.accountId && own(delta.nonceDelta()).asInt() === 1n);

    // Pinned Miden 0.17 v1 tail, also read by Guardian 0.20's summaryBoundBlockNum:
    // height (u32 LE), block commitment, kernel expiration delta (u16), six user-param felts.
    // Reading the owned words here also works on Node, whose GC-backed Word has no free().
    const offset = bytes.length - (4 + 32 + 2 + 6 * 8);
    const commitment = own(summary.blockCommitment());
    requireEvidence(bytes[0] === 1 && offset > 0 && matchesNoteFileEncoding(commitment, bytes.subarray(offset + 4, offset + 36)));
    const boundBlock = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
    const params = summary.userParams().map(own);
    requireEvidence(params.length === 6);
    const approvalExpiresAt = Number(params[0].asInt());
    requireEvidence(isBlock(approvalExpiresAt) && approvalExpiresAt > boundBlock);
    return {
      version: 1, network: 'testnet', accountId: handle.accountId, guardianCommitment: handle.guardianCommitment, nonce: handle.nonce,
      proposalId: own(summary.toCommitment()).toHex(), txId: transactionIdFromDelta(row.nonce, prevCommitment, newCommitment, summary),
      prevCommitment, newCommitment, boundBlock, boundBlockCommitment: commitment.toHex(), approvalExpiresAt, candidateTimestamp: timestamp,
    };
  });
  return { identity, status, reason: status === 'discarded' ? row.status.reason : undefined };
}

function matchesAccount(state: StateObject, id: string, nonce: number, commitment: string, check?: (account: Account) => boolean) {
  if (state.accountId !== id || word(state.commitment) !== commitment) return false;
  const bytes = Uint8Array.from(atob(state.stateJson.data), ch => ch.charCodeAt(0));
  return withNoteHandles(own => {
    const account = own(Account.deserialize(bytes));
    return matchesNoteFileEncoding(account, bytes) && own(account.id()).toString() === id &&
      own(account.nonce()).asInt() === BigInt(nonce) && own(account.to_commitment()).toHex() === commitment && (!check || check(account));
  });
}

async function queueAcceptsSubmissions({ guardian, check }: CandidateSources, candidate: CandidateIdentity, pending: boolean) {
  const tail = await guardian.getStateTail(candidate.accountId);
  check();
  requireEvidence(typeof tail.acceptsSubmissions === 'boolean');
  if (pending) {
    requireEvidence(tail.queue.length === 1);
    const [entry] = tail.queue;
    // Guardian 0.20 sets the optimistic state's updatedAt to its newest candidate's generation.
    requireEvidence(entry.nonce === candidate.nonce && word(entry.prevCommitment) === candidate.prevCommitment &&
      word(entry.newCommitment) === candidate.newCommitment && tail.state.updatedAt === candidate.candidateTimestamp &&
      matchesAccount(tail.state, candidate.accountId, candidate.nonce, candidate.newCommitment));
  } else {
    requireEvidence(tail.queue.length === 0 && tail.acceptsSubmissions &&
      matchesAccount(tail.state, candidate.accountId, candidate.nonce - 1, candidate.prevCommitment));
  }
  return tail.acceptsSubmissions;
}

async function blockHeader({ rpc, check }: CandidateSources, height?: number) {
  const header = await rpc.getBlockHeaderByNumber(height);
  return withNoteHandles(own => {
    own(header);
    check();
    const number = header.blockNum();
    requireEvidence(isBlock(number) && (height === undefined || number === height));
    return { number, hash: own(header.commitment()).toHex() };
  });
}

async function accountCommitment({ rpc, check }: CandidateSources, accountId: string, height: number) {
  const scope = noteHandleScope();
  try {
    const id = scope.own(AccountId.fromHex(accountId));
    const proof = scope.own(await rpc.getAccountProof(id, undefined, height));
    check();
    requireEvidence(proof.blockNum() === height && scope.own(proof.accountId()).toString() === accountId);
    return scope.own(proof.accountCommitment()).toHex();
  } finally { scope.close(); }
}

async function scan({ rpc, check }: CandidateSources, candidate: CandidateIdentity, from: number, through: number) {
  let included: number | undefined;
  for (let first = from; first <= through; first += pageSize) {
    const last = Math.min(first + pageSize - 1, through);
    // The RPC collects all response pages. Its web binding consumes the account argument.
    const records = await rpc.syncTransactions(first, last, [AccountId.fromHex(candidate.accountId)]);
    withNoteHandles(own => {
      const rows = records.map(own);
      check();
      for (const row of rows) {
        const height = row.blockNum();
        requireEvidence(isBlock(height) && height >= first && height <= last && own(row.accountId()).toString() === candidate.accountId);
        if (own(row.id()).toHex() === candidate.txId) {
          requireEvidence(included === undefined);
          included = height;
        }
        // Other transactions can include a predecessor which landed after this approval's bound.
        // These rows expose no nonce. The account proof determines whether its predecessor still stands.
      }
    });
  }
  return included;
}

/** Inspect authenticated Guardian state and the account's chain interval without loading a private note. */
export async function inspectCandidateEvidence(sources: CandidateSources, handle: Locator,
  expected?: CandidateIdentity): Promise<ExpiredCandidateInspection> {
  const { guardian, check, checkAccount } = sources;
  check();
  try {
    requireEvidence(handle.version === 1 && handle.network === 'testnet' && isNonce(handle.nonce) && handle.nonce > 0);
    const first = readDelta(await guardian.getDelta(handle.accountId, handle.nonce), handle);
    check();
    const { identity, status } = first;
    if (identity.approvalExpiresAt - identity.boundBlock + 1 > maxWindowBlocks) {
      return inconclusive('The signed approval window exceeds the 4,096 blocks this inspection can verify.');
    }
    const sameProposal = identity.proposalId === handle.proposalId;
    const exact = sameProposal && (!handle.txId || handle.txId === identity.txId) && (!expected || sameTransition(identity, expected));
    if (!exact && status !== 'canonical') return inconclusive('Guardian is tracking a different candidate at this nonce.');
    if (expected && exact && (status === 'candidate' ? !sameCandidate(identity, expected) :
      !candidateTimeAtOrAfter(identity.candidateTimestamp, expected.candidateTimestamp))) {
      return inconclusive('The recorded candidate generation has changed.');
    }
    const head = await guardian.getCanonicalNonce(handle.accountId);
    check();
    const headHash = word(head.commitment);
    requireEvidence(head.accountId === handle.accountId && isNonce(head.nonce));
    const state = await guardian.getState(handle.accountId);
    check();
    requireEvidence(matchesAccount(state, handle.accountId, head.nonce, headHash, checkAccount));

    const start = await blockHeader(sources);
    requireEvidence(start.number >= identity.boundBlock);
    const bound = await blockHeader(sources, identity.boundBlock);
    requireEvidence(bound.hash === identity.boundBlockCommitment);
    const through = Math.min(start.number, identity.approvalExpiresAt);
    let included = await scan(sources, identity, identity.boundBlock, through);
    const tip = await blockHeader(sources);
    requireEvidence(tip.number >= start.number);
    if (tip.number !== start.number) requireEvidence((await blockHeader(sources, start.number)).hash === start.hash);
    else requireEvidence(tip.hash === start.hash);
    const later = await scan(sources, identity, through + 1, Math.min(tip.number, identity.approvalExpiresAt));
    requireEvidence(included === undefined || later === undefined);
    included ??= later;
    const onChain = await accountCommitment(sources, handle.accountId, tip.number);
    requireEvidence((await blockHeader(sources, tip.number)).hash === tip.hash);

    const predecessor = head.nonce === identity.nonce - 1 && headHash === identity.prevCommitment;
    const unchanged = predecessor && (head.nonce === 0 ? onChain === emptyWord : onChain === headHash);
    let result: ExpiredCandidateInspection;
    let acceptsSubmissions: boolean | undefined;
    if (included !== undefined) {
      const canonical = head.nonce === identity.nonce ? headHash === identity.newCommitment : head.nonce > identity.nonce;
      requireEvidence((canonical && onChain === headHash) || (predecessor && onChain === identity.newCommitment));
      if (exact) result = { status: 'landed', receipt: { proposalId: identity.proposalId, txId: identity.txId, block: included } };
      else if (!sameProposal && canonical && status === 'canonical' && (expected?.txId ?? handle.txId) !== identity.txId) result = { status: 'replaced' };
      else return inconclusive('The included transaction cannot be attributed to the reviewed candidate.');
    } else {
      requireEvidence(exact && unchanged);
      acceptsSubmissions = await queueAcceptsSubmissions(sources, identity, status === 'candidate');
      if (status === 'candidate') {
        result = tip.number <= identity.approvalExpiresAt
          ? { status: 'notExpired', approvalExpiresAt: identity.approvalExpiresAt, observedTip: tip.number }
          : { status: 'eligible', review: Object.freeze({ ...identity, observedTip: tip.number, acceptsSubmissions }) };
      } else {
        if (status === 'retained') result = { status: 'retained' };
        else if (status === 'discarded' && first.reason === 'client_abandoned' && tip.number > identity.approvalExpiresAt) result = { status: 'abandoned' };
        else return inconclusive('Guardian and the chain cannot establish a final outcome for this transaction.');
      }
    }
    const latest = readDelta(await guardian.getDelta(handle.accountId, handle.nonce), handle);
    check();
    const lastHead = await guardian.getCanonicalNonce(handle.accountId);
    check();
    requireEvidence(sameCandidate(identity, latest.identity) && status === latest.status && first.reason === latest.reason &&
      lastHead.accountId === handle.accountId && lastHead.nonce === head.nonce && word(lastHead.commitment) === headHash);
    if (acceptsSubmissions !== undefined) {
      requireEvidence(await queueAcceptsSubmissions(sources, identity, status === 'candidate') === acceptsSubmissions);
    }
    return result;
  } catch {
    check();
    return inconclusive('Guardian and Miden could not verify the signed candidate, its account state, and its full block interval.');
  }
}
