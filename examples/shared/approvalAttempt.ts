import type { Progress } from '@gotty/miden';
import { ApprovalPublicationError, LocalProverUnavailableError } from '@gotty/miden/miden/errors';

/** Once proving starts, the transaction owns recovery even if the worker becomes unavailable. */
export function approvalAttempt(session: AbortSignal, action: AbortSignal, onProgress?: Progress) {
  let proving = false;
  const progress: Progress = stage => {
    if (stage === 'proving') proving = true;
    onProgress?.(stage);
  };
  function retained(error: unknown, reviewId: string, signed: boolean) {
    if (session.aborted || action.aborted || proving) return;
    if (error instanceof ApprovalPublicationError && error.proposalId === reviewId) return 'publication';
    if (signed && error instanceof LocalProverUnavailableError) return 'startup';
  }
  return { progress, retained };
}
