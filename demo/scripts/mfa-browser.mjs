import { logout, waitForClientInitialized } from '@dynamic-labs-sdk/client';
import { connectEvmSigner } from '@gotty/miden';
import { fromDynamicWallet } from '@gotty/miden/dynamic';
import { createPilotDynamic } from '../src/dynamic.ts';
import { assertSandbox, verifySigning } from './mfa-fixture.mjs';
import { openTestWallet } from './mfa-wallet.mjs';

window.checkSandbox = async environmentId => {
  const client = createPilotDynamic(environmentId);
  await waitForClientInitialized(client);
  assertSandbox(client);
  window.runTest = async otp => {
    try {
      const { wallet, nextCode, loginPrompts } = await openTestWallet(client, otp);
      window.phase = 'signing MFA';
      const signal = AbortSignal.timeout(90_000);
      const signing = await verifySigning((onStepUp, onSignature) =>
        connectEvmSigner({ signal, wallet: fromDynamicWallet({ client, wallet, onStepUp, onSignature }) }), nextCode);
      return { loginPrompts, ...signing };
    } finally {
      if (client.user) await logout(client);
    }
  };
};
