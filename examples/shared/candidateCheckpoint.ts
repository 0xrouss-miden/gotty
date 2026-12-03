import type { CandidateAbandonmentCheckpoint, ExpiredCandidateReview } from '@gotty/miden';

const words = ['guardianCommitment', 'proposalId', 'txId', 'prevCommitment', 'newCommitment', 'boundBlockCommitment'] as const;
const identityKeys = ['version', 'network', 'accountId', 'nonce', ...words, 'boundBlock', 'approvalExpiresAt', 'candidateTimestamp'] as const;
const block = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;

export function parseCandidateCheckpoint(value: unknown, accountId: string): CandidateAbandonmentCheckpoint {
  const invalid = () => new Error('Choose a candidate checkpoint for this Miden account.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const cp = value as Record<string, unknown>;
  const acknowledged = cp.phase === 'acknowledged';
  const allowed = new Set<string>([...identityKeys, 'phase', ...(acknowledged ? ['guardianState', 'abandonRequestedAt'] : [])]);
  if (Object.keys(cp).some(key => !allowed.has(key)) || cp.version !== 1 || cp.network !== 'testnet' || cp.accountId !== accountId ||
      (!acknowledged && cp.phase !== 'prepared') || typeof cp.nonce !== 'number' || !Number.isSafeInteger(cp.nonce) || cp.nonce < 1 ||
      !words.every(key => typeof cp[key] === 'string' && /^0x[0-9a-f]{64}$/.test(cp[key])) ||
      !block(cp.boundBlock) || !block(cp.approvalExpiresAt) || typeof cp.candidateTimestamp !== 'string' || !cp.candidateTimestamp ||
      (acknowledged && cp.guardianState !== 'pending' && cp.guardianState !== 'abandoned' && cp.guardianState !== 'retained') ||
      (cp.abandonRequestedAt !== undefined && typeof cp.abandonRequestedAt !== 'string')) throw invalid();
  return cp as CandidateAbandonmentCheckpoint;
}

export function candidateKey(identity: ExpiredCandidateReview | CandidateAbandonmentCheckpoint): string {
  return JSON.stringify(identityKeys.map(key => identity[key]));
}

type Acknowledgement = Extract<CandidateAbandonmentCheckpoint, { phase: 'acknowledged' }>;
export type SavedCandidate = {
  key: string;
  attempt: number;
  checkpoint: CandidateAbandonmentCheckpoint;
  previousAcknowledgement?: Acknowledgement;
};

function openCheckpoints(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('gotty-example-candidate-abandonments-testnet', 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('checkpoints', { keyPath: ['wallet', 'key'] });
      store.createIndex('byAccount', ['wallet', 'checkpoint.accountId']);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(new Error('This browser could not open its candidate checkpoint storage.', { cause: open.error }));
  });
}

export async function savedCandidates(wallet: string, accountId: string): Promise<SavedCandidate[]> {
  const db = await openCheckpoints();
  try {
    return await new Promise<SavedCandidate[]>((resolve, reject) => {
      const request = db.transaction('checkpoints').objectStore('checkpoints').index('byAccount').getAll([wallet.toLowerCase(), accountId]);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

/** One owner request per reviewed revision, even when two tabs have inspected the same candidate. */
export async function saveCandidateCheckpoint(
  address: string, checkpoint: CandidateAbandonmentCheckpoint, reviewedAttempt: number, sessionSignal: AbortSignal,
): Promise<SavedCandidate> {
  // After Guardian replies, finish recording its acknowledgement on the original wallet's prepared attempt.
  const signal = checkpoint.phase === 'prepared' ? sessionSignal : undefined;
  signal?.throwIfAborted();
  const wallet = address.toLowerCase();
  const key = candidateKey(checkpoint);
  const db = await openCheckpoints();
  try {
    signal?.throwIfAborted();
    return await new Promise<SavedCandidate>((resolve, reject) => {
      const tx = db.transaction('checkpoints', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('checkpoints');
      const read = store.get([wallet, key]);
      const attempt = reviewedAttempt + 1;
      const saved: SavedCandidate & { wallet: string } = { wallet, key, attempt, checkpoint };
      let failure: Error | undefined;
      const abort = () => { try { tx.abort(); } catch { /* The transaction may already have committed. */ } };
      signal?.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => { signal?.removeEventListener('abort', abort); resolve(saved); };
      tx.onabort = () => { signal?.removeEventListener('abort', abort); reject(failure ?? signal?.reason ?? new Error('This browser could not save the candidate checkpoint.', { cause: tx.error })); };
      read.onsuccess = () => {
        const previous = read.result as SavedCandidate | undefined;
        const expected = checkpoint.phase === 'prepared' ? reviewedAttempt : attempt;
        if ((previous?.attempt ?? 0) !== expected) {
          failure = new Error('The saved request changed in another tab. Inspect the operation again to find its checkpoint.');
          tx.abort();
        } else {
          // Older rows keep their acknowledgement only in checkpoint. Move it to history
          // when a new attempt replaces it, in the same transaction as the revision check.
          const earlier = checkpoint.phase === 'prepared' && previous?.checkpoint.phase === 'acknowledged'
            ? previous.checkpoint : previous?.previousAcknowledgement;
          if (earlier?.phase === 'acknowledged' && candidateKey(earlier) === key) saved.previousAcknowledgement = earlier;
          store.put(saved);
        }
      };
    });
  } finally { db.close(); }
}
