import {
  isUserMissingMfaAuth, logout, sendEmailOTP, verifyOTP, waitForClientInitialized,
} from '@dynamic-labs-sdk/client';
import { connectEvmSigner } from '@gotty/miden';
import { fromDynamicWallet } from '@gotty/miden/dynamic';
import { authenticatorSetup } from '../src/authenticator.ts';
import { createPilotDynamic } from '../src/dynamic.ts';
import { signInChallenges } from '../src/sign-in.ts';
import { ensureEmbeddedWallets } from '../src/wallets.ts';
import { assertSandbox, testAuthenticator, verifySigning } from './mfa-fixture.mjs';

async function enroll(client, id, otp, signal) {
  const setup = authenticatorSetup(client, id, signal);
  if ((await setup.inspect()).kind !== 'ready') throw new Error('Expected a new sandbox account.');
  let step = await setup.register();
  if (step.kind === 'email') {
    const link = await setup.sendEmail();
    step = await setup.verifyEmail(link.verification, otp);
  }
  if (step.kind !== 'scan') throw new Error('Sandbox enrollment unavailable.');
  const nextCode = await testAuthenticator(step.uri);
  step = await setup.verifyDevice(step.id, await nextCode());
  if (step.kind === 'backup') {
    // Recovery material for this disposable account remains inside this browser.
    const backup = await setup.viewCodes();
    if (backup.kind === 'codes') step = await setup.saved();
    else step = backup;
  }
  if (step.kind !== 'done' || (await setup.inspect()).kind !== 'existing') throw new Error('Enrollment incomplete.');
  return nextCode;
}

window.checkSandbox = async environmentId => {
  const client = createPilotDynamic(environmentId);
  await waitForClientInitialized(client);
  assertSandbox(client);
  window.runTest = async otp => {
    assertSandbox(client);
    const signal = AbortSignal.timeout(180000);
    const email = 'gotty-' + crypto.randomUUID() + '+dynamic_test@example.com';
    async function login() {
      assertSandbox(client);
      const otpVerification = await sendEmailOTP({ email }, client);
      await verifyOTP({ otpVerification, verificationToken: otp }, client);
      if (!client.user?.id || client.user.email !== email) throw new Error('Unexpected test identity.');
      return client.user.id;
    }

    try {
      const id = await login();
      window.phase = 'test authenticator enrollment';
      const nextCode = await enroll(client, id, otp, signal);
      await logout(client);
      window.phase = 'second sandbox login';
      if (await login() !== id) throw new Error('Test identity changed.');
      let loginPrompts = 0;
      if (isUserMissingMfaAuth(client)) {
        window.phase = 'session MFA';
        const choices = await signInChallenges(client, id, signal);
        const totp = choices.find(choice => choice.method === 'totp');
        if (!totp) throw new Error('Expected the new test authenticator.');
        await totp.verify(await nextCode());
        loginPrompts++;
      }
      window.phase = 'embedded wallet selection';
      const [wallet, extra] = await ensureEmbeddedWallets(client, id, signal, () => {});
      if (!wallet || extra) throw new Error('Expected one disposable embedded wallet.');
      window.phase = 'signing MFA';
      const signing = await verifySigning((onStepUp, onSignature) =>
        connectEvmSigner({ signal, wallet: fromDynamicWallet({ client, wallet, onStepUp, onSignature }) }), nextCode);
      return { loginPrompts, ...signing };
    } finally {
      if (client.user) await logout(client);
    }
  };
};
