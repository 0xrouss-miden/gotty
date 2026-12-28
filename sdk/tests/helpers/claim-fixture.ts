import type { TestContext } from 'node:test';
import { NoteFile } from '@miden-sdk/miden-sdk';
import type { AccountSigner } from '../../src/miden/guardian/authority.ts';
import { createGuardianFixture } from './guardian-fixture.ts';

/** The same input can reopen a Guardian proposal or start a fresh review after the fixture removes that proposal. */
export async function createClaimFixture(t: TestContext, signCommitmentWithSignal?: AccountSigner['signCommitmentWithSignal']) {
  const fixture = await createGuardianFixture(t, signCommitmentWithSignal);
  const { chain, device, secondId, receive, session } = fixture;
  await device.notes.import(NoteFile.fromInputNote((await chain.notes.get(secondId))!.toInputNote()));
  const prepare = () => session.prepareClaim(secondId, { faucetId: receive.faucetId, confirmDisclosure: async () => true });
  return { ...fixture, prepare };
}
