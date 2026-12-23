import { whileActive } from '../lifetime.ts';
import { PilotError } from '../miden/errors.ts';

export type StepUpChallenge = {
  method: 'email' | 'totp' | 'passkey';
  send?: () => Promise<void>;
  verify: (code: string) => Promise<void>;
};

type Requirement = {
  isRequired: boolean;
  credentials: readonly { format: string; id: string }[];
  defaultCredentialId?: string;
};

type Verification = {
  signal: AbortSignal;
  check(): void;
  onStepUp?: (challenge: StepUpChallenge, signal: AbortSignal) => Promise<void>;
  passkey(): Promise<unknown>;
  totp(code: string): Promise<unknown>;
  sendEmail(): Promise<(code: string) => Promise<unknown>>;
};

/** One verification dialog belongs to one signing request. Its callbacks expire when it closes. */
export async function verifyEmbeddedSignature(requirement: Requirement, services: Verification) {
  const { signal, onStepUp, check } = services;
  check();
  if (!requirement.isRequired) return;
  if (!onStepUp) throw new PilotError('This Dynamic wallet requires an onStepUp handler for signature verification.');
  const supported = requirement.credentials.filter(({ format }) => ['email', 'passkey', 'totp'].includes(format));
  const method = (supported.find(entry => entry.id === requirement.defaultCredentialId) ?? supported[0])?.format;
  if (method !== 'email' && method !== 'passkey' && method !== 'totp') {
    throw new PilotError('Dynamic has no supported verification method for this signature.');
  }

  const dialog = new AbortController();
  const active = AbortSignal.any([signal, dialog.signal]);
  function assertOpen() { active.throwIfAborted(); check(); }
  let verifyEmail: Awaited<ReturnType<Verification['sendEmail']>> | undefined;
  let emailRequest = 0;
  let verified = false;
  const challenge: StepUpChallenge = {
    method,
    async verify(code) {
      assertOpen();
      const request = emailRequest;
      if (method === 'passkey') await services.passkey();
      else if (method === 'totp') await services.totp(code);
      else {
        if (!verifyEmail) throw new PilotError('Request a code to continue.');
        await verifyEmail(code);
      }
      assertOpen();
      if (request !== emailRequest) throw new PilotError('Use the latest code to continue.');
      verified = true;
    },
  };
  if (method === 'email') challenge.send = async () => {
    assertOpen();
    const request = ++emailRequest;
    verifyEmail = undefined;
    verified = false;
    const verify = await services.sendEmail();
    assertOpen();
    if (request === emailRequest) verifyEmail = verify;
  };
  try {
    await whileActive(active, () => onStepUp(challenge, active));
    assertOpen();
    if (!verified) throw new PilotError('Complete Dynamic signature verification before closing the dialog.');
  } finally { dialog.abort(); }
}
