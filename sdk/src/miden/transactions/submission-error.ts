/** Miden 0.19.2 exposes Rust's SubmissionOutcomeUnknown as text. Only this
 * exact outcome for this execution permits retaining the proof for resend.
 * All other failures leave the original transaction available for lookup.
 */
export function isSubmissionOutcomeUnknown(error: unknown, txId: string): boolean {
  return error instanceof Error && typeof error.message === 'string' &&
    error.message.startsWith(`failed to submit proven transaction: submission of transaction ${txId} came back without a definite outcome,`);
}
