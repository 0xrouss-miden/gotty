import { logout, waitForClientInitialized } from '@dynamic-labs-sdk/client';
import { fromDynamicWallet } from '@gotty/miden/dynamic';
import { directArc } from '@gotty/bridge';
import { useEmbeddedWallet } from '../../bridge/scripts/live/browser.mjs';
import { createPilotDynamic } from '../src/dynamic.ts';
import { fundingWallet } from '../src/funding/dynamic-wallet.ts';
import { requireWalletAccess } from '../src/sign-in.ts';
import { embeddedEvmWallets } from '../src/wallets.ts';
import { assertSandbox, testAuthenticator } from './mfa-fixture.mjs';
import { openTestWallet } from './mfa-wallet.mjs';

function check(value) {
  if (!value) throw new Error('Unexpected Dynamic test wallet state.');
}

// A second, same-origin page holds only the test authenticator in memory.
// Reloading the app must recover Dynamic, Gotty and the journal on its own.
if (!window.opener) {
  let next;
  window.pair = async uri => {
    check(!next);
    next = await testAuthenticator(uri);
    return next;
  };
  window.nextCode = () => next();
}

let client;
async function initialize(environmentId) {
  check(!client && window.opener?.origin === location.origin);
  client = createPilotDynamic(environmentId);
  await waitForClientInitialized(client);
}

window.checkSandbox = async environmentId => {
  await initialize(environmentId);
  assertSandbox(client);
};

window.startWallet = async otp => {
  const { wallet, loginPrompts } = await openTestWallet(client, otp, window.opener.pair);
  check(loginPrompts === 1);
  const owner = { id: client.user.id, address: wallet.address };
  bindWallet(wallet);
  return owner;
};

window.restoreWallet = async ({ environmentId, id, address }) => {
  await initialize(environmentId);
  assertSandbox(client, id);
  requireWalletAccess(client, id);
  const [wallet, extra] = embeddedEvmWallets(client);
  check(wallet && !extra && wallet.address === address);
  bindWallet(wallet);
};

window.closeWallet = async () => {
  if (client?.user) await logout(client);
};

function bindWallet(wallet) {
  const user = client.user.id;
  const verify = async (challenge, signal) => {
    check(challenge.method === 'totp');
    const code = await window.opener.nextCode();
    signal.throwIfAborted();
    assertSandbox(client, user);
    await challenge.verify(code);
  };
  const signer = fromDynamicWallet({ client, wallet, onStepUp: verifyTypedData });
  let signing;
  async function verifyTypedData(challenge, signal) {
    check(signing && !signing.verified);
    await verify(challenge, signal);
    signing.verified = true;
  }
  useEmbeddedWallet({
    signer: {
      ...signer,
      async signTypedData(data, signal, beforePrompt) {
        check(!signing);
        const spending = data.primaryType === 'MidenTransaction';
        // Validate the proposal before asking Dynamic for a code. Do not copy
        // typed messages or signatures to the runner.
        await window.testSignature({ primaryType: data.primaryType,
          message: spending ? { txSummaryHash: data.message.txSummaryHash } : undefined });
        signing = { verified: false };
        try {
          const signature = await signer.signTypedData(data, signal, async () => {
            if (spending) check(signing.verified);
            await beforePrompt?.();
          });
          await window.testSigned(spending, signing.verified);
          return signature;
        } finally { signing = undefined; }
      },
    },
    source(current, step, key) {
      check(current.route === directArc.id && ['approve', 'deposit'].includes(step));
      let verified = false;
      const source = fundingWallet({ client, selected: wallet, async verify(challenge, signal) {
        check(!verified);
        await verify(challenge, signal);
        verified = true;
      } }, directArc, BigInt(current.amount), fee => window.testGas(fee));
      return {
        async prepareWallet(from, signal, call) {
          await window.testSignSource(call, current);
          await source.prepareWallet(from, signal, call);
          check(verified);
        },
        async send(call, signal, beforeBroadcast) {
          check(verified);
          let saved;
          const result = await source.send(call, signal, async hash => {
            await beforeBroadcast(hash);
            const record = JSON.parse(localStorage.getItem(key));
            check(record[step === 'approve' ? 'approval' : 'deposit']?.hash === hash);
            await window.testBroadcast(hash);
            saved = hash;
          });
          check(saved && saved.toLowerCase() === result.toLowerCase());
          return result;
        },
      };
    },
  });
}
