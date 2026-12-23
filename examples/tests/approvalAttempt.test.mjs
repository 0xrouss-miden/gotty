import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApprovalPublicationError, LocalProverUnavailableError } from '@gotty/miden/miden/errors';
import { approvalAttempt } from '../shared/approvalAttempt.ts';

test('only the signed review survives a local prover startup failure, and only before proving', () => {
  const active = new AbortController().signal;
  const updates = [];
  const attempt = approvalAttempt(active, active, stage => updates.push(stage));
  const unavailable = new LocalProverUnavailableError();
  const unknown = new ApprovalPublicationError('original', new Error('Interrupted'));
  assert.equal(attempt.retained(unknown, 'other', false), undefined);
  assert.equal(attempt.retained(unknown, 'original', false), 'publication');
  assert.equal(attempt.retained(unavailable, 'original', false), undefined);
  assert.equal(attempt.retained(unavailable, 'original', true), 'startup');
  assert.equal(attempt.retained(new Error(unavailable.message), 'original', true), undefined);
  attempt.progress('proving');
  assert.equal(attempt.retained(unavailable, 'original', true), undefined);
  attempt.progress('submitting');
  assert.deepEqual(updates, ['proving', 'submitting']);
  assert.equal(attempt.retained(unavailable, 'original', true), undefined);
});

test('a late approval failure cannot reopen a canceled review or a closed session', () => {
  for (const canceled of ['session', 'action']) {
    const session = new AbortController(), action = new AbortController();
    const attempt = approvalAttempt(session.signal, action.signal);
    (canceled === 'session' ? session : action).abort();
    assert.equal(attempt.retained(new LocalProverUnavailableError(), 'original', true), undefined);
    assert.equal(attempt.retained(new ApprovalPublicationError('original', new Error()), 'original', true), undefined);
  }
});
