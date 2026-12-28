import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arcKey, newArcFixture } from './dynamic/funding-fixture.mjs';

async function externalFunding(t) {
  const fixture = await newArcFixture(t);
  await fixture.button('Review deposit').click();
  await fixture.button('Approve USDC').waitFor();
  return fixture;
}

for (const stage of ['preparation', 'final access', 'permission']) {
  test('a stalled ' + stage + ' request releases the funding lock when the session ends', async t => {
    const { page, button, prompts } = await externalFunding(t);
    if (stage === 'permission') {
      await page.evaluate(() => { window.signing.accountAccess = 'hidden'; });
      await button('Approve USDC').click();
      await button('Review wallet access').waitFor();
    }
    await page.evaluate(stage => {
      const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
      window.signing.pauseWallet = method => {
        if (stage === 'permission') return method === 'wallet_requestPermissions';
        if (stage === 'preparation') return method === 'eth_chainId';
        return method === 'eth_accounts' && !!JSON.parse(localStorage.getItem(key)).approval;
      };
    }, stage);
    await button(stage === 'permission' ? 'Review wallet access' : 'Approve USDC').click();
    await page.waitForFunction(() => !!window.signing.resumeWallet);
    await page.evaluate(() => window.signing.suspend());
    await button('Reconnect to Miden').click();
    await button('View deposit').click();
    await button('Edit amount').click();
    await button('Review deposit').waitFor();
    // The old reply cannot submit a transaction or restore the discarded draft.
    await page.evaluate(() => window.signing.resumeWallet());
    assert.deepEqual(await prompts(), stage === 'permission' ? ['access'] : []);
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('gotty:arc-testnet/'))), false);
  });
}

test('a provider replacement after the approval is saved stops the old wallet and restores the draft', async t => {
  const { page, button, prompts } = await externalFunding(t);
  const draft = await page.evaluate(key => {
    window.signing.onChainRead = () => {
      if (JSON.parse(localStorage.getItem(key)).approval) window.signing.replaceProvider();
    };
    return localStorage.getItem(key);
  }, arcKey);
  await button('Approve USDC').click();
  await page.getByText(/Check the selected wallet and network/).waitFor();
  assert.deepEqual(await prompts(), []);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), draft);
});

test('a lost wallet reply hides stale actions while the first status check is still pending', async t => {
  const { page, button, prompts } = await externalFunding(t);
  await page.evaluate(() => {
    window.signing.lostApproval = true;
    window.signing.onChainRead = () => {
      window.testBridgeRpc = () => {
        window.signing.checkingDeposit = true;
        return new Promise(() => {});
      };
    };
  });
  await button('Approve USDC').click();
  await page.waitForFunction(() => window.signing.checkingDeposit);
  const warning = page.getByText(/Check the original request in your wallet/);
  async function checkPending() {
    assert.equal(await button('Approve USDC').count(), 0);
    assert.equal(await button('Edit amount').count(), 0);
    assert.equal(await warning.count(), 1);
  }
  await checkPending();
  await button('Check status').click();
  await checkPending();
  await page.evaluate(() => {
    delete window.signing.onChainRead;
    delete window.testBridgeRpc;
    sessionStorage.approved = 'yes';
  });
  await button('Check status').click();
  await button('Deposit USDC').waitFor();
  assert.equal(await warning.count(), 0);
  assert.deepEqual(await prompts(), ['approve']);
});

test('disconnecting after dispatch keeps the prompt lock and saves the original approval hash', async t => {
  const { page, button, prompts } = await externalFunding(t);
  await page.evaluate(() => { window.signing.delayApproval = true; });
  await button('Approve USDC').click();
  await page.waitForFunction(() => !!window.signing.returnApproval);
  await page.getByText(/If the request closed without a reply/).waitFor();
  await page.evaluate(() => window.signing.suspend());
  await button('Reconnect to Miden').click();
  await button('View deposit').click();
  await button('Archive transfer').click();
  await button('Confirm archive').click();
  await page.getByText(/A funding request is open/).waitFor();
  await button('Keep tracking').click();
  await page.evaluate(() => window.signing.returnApproval());
  await page.waitForFunction(() => {
    const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
    return !!JSON.parse(localStorage.getItem(key))?.approval?.hash;
  });
  await button('Check status').click();
  await page.getByRole('link', { name: 'View approval' }).waitFor();
  assert.deepEqual(await prompts(), ['approve']);
});

for (const outcome of ['selected', 'unchanged network', 'changed account']) {
  test('an injected wallet adds Arc and rechecks access before approving (' + outcome + ')', async t => {
    const { page, button, prompts } = await externalFunding(t);
    const draft = await page.evaluate(({ key, outcome }) => {
      sessionStorage.network = '0x1';
      Object.assign(window.signing, {
        missingArc: true, ignoreSelection: outcome === 'unchanged network', switchDuringAccess: outcome === 'changed account',
      });
      return localStorage.getItem(key);
    }, { key: arcKey, outcome });
    await button('Approve USDC').click();
    if (outcome === 'selected') {
      await page.getByText(/Waiting for the original USDC approval/).waitFor();
      assert.deepEqual(await prompts(), ['add Arc', 'approve']);
    } else {
      await page.getByText(/Select the original account on Arc Testnet/).waitFor();
      assert.deepEqual(await prompts(), ['add Arc']);
      assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), draft);
    }
    assert.deepEqual(await page.evaluate(() => window.signing.addedChain), {
      chainId: '0x4cef52', chainName: 'Arc Testnet', rpcUrls: ['https://rpc.testnet.arc.io'],
      nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 }, blockExplorerUrls: ['https://explorer.testnet.arc.io'],
    });
  });
}

test('WalletConnect switches the Dynamic routing network and verifies it before approval', async t => {
  const { page, button, prompts } = await externalFunding(t);
  await page.evaluate(() => {
    sessionStorage.network = '0x1';
    Object.assign(window.signing, { walletConnect: true, ignoreSelection: true });
  });
  await button('Approve USDC').click();
  await page.getByText(/Select the original account on Arc Testnet/).waitFor();
  assert.equal(await page.evaluate(() => window.signing.networkSelection), '5042002');
  assert.deepEqual(await prompts(), []);
  await page.evaluate(() => { window.signing.ignoreSelection = false; });
  await button('Approve USDC').click();
  await page.getByText(/Waiting for the original USDC approval/).waitFor();
  assert.deepEqual(await prompts(), ['approve']);
});

for (const missing of ['wrong network', 'wrong account', 'excluded chain', 'missing method', 'revoked after save']) {
  test('WalletConnect checks the grant before dispatch (' + missing + ')', async t => {
    const { page, button, prompts } = await externalFunding(t);
    const draft = await page.evaluate(({ key, missing }) => {
      sessionStorage.network = '0x4cef52';
      window.signing.walletConnect = true;
      window.signing.grant = () => {
        if (missing !== 'revoked after save') return missing;
        if (JSON.parse(localStorage.getItem(key)).approval) return 'missing method';
      };
      return localStorage.getItem(key);
    }, { key: arcKey, missing });
    await button('Approve USDC').click();
    await page.getByText(/Reconnect WalletConnect/).waitFor();
    assert.deepEqual(await prompts(), []);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), draft);
    assert.equal(await button('Review wallet access').count(), 0);
  });
}

test('mobile MetaMask requires a paired network and account before requesting approval', async t => {
  const { page, button, prompts } = await externalFunding(t);
  const draft = await page.evaluate(key => {
    sessionStorage.network = '0x1';
    Object.assign(window.signing, { mobileMetaMask: true, unpaired: true });
    return localStorage.getItem(key);
  }, arcKey);
  await button('Approve USDC').click();
  await page.getByText(/Reconnect MetaMask/).waitFor();
  await page.evaluate(() => { Object.assign(window.signing, { unpaired: false, accountAccess: 'hidden' }); });
  await button('Approve USDC').click();
  await page.waitForFunction(() => window.signing.networkSelection === '5042002');
  await page.getByText(/Reconnect MetaMask/).waitFor();
  assert.equal(await button('Review wallet access').count(), 0);
  assert.deepEqual(await prompts(), []);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), draft);
});

for (const wallet of ['WalletConnect', 'MetaMask']) {
  test(wallet + ' selects the paired network and releases only a confirmed refusal', async t => {
    const { page, button, prompts } = await externalFunding(t);
    const draft = await page.evaluate(({ key, wallet }) => {
      sessionStorage.network = '0x1';
      window.signing.mobileMetaMask = wallet === 'MetaMask';
      window.signing.walletConnect = wallet === 'WalletConnect';
      return localStorage.getItem(key);
    }, { key: arcKey, wallet });
    async function approveWithError(code) {
      await page.evaluate(code => {
        window.signing.approvalError = window.signing.mobileMetaMask ? 53 : code;
        window.signing.rpcCode = code;
      }, code);
      await button('Approve USDC').click();
    }

    await approveWithError(wallet === 'MetaMask' ? 4001 : 5000);
    await page.getByText('Wallet request declined.').waitFor();
    assert.equal(await page.evaluate(() => window.signing.networkSelection), '5042002');
    assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), draft);
    await approveWithError(4100);
    await page.getByText('Reconnect ' + wallet).waitFor();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), draft);
    assert.equal(await button('Review wallet access').count(), 0);
    await approveWithError(-32603);
    await page.getByLabel('Original Arc transaction hash').waitFor();
    assert.deepEqual(await prompts(), ['approve', 'approve', 'approve']);
    assert.equal(await button('Approve USDC').count(), 0);
  });
}

test('hash guidance disappears when polling verifies the original approval or deposit', async t => {
  const { page, button, prompts } = await externalFunding(t);
  await page.clock.install();
  const input = page.getByLabel('Original Arc transaction hash');
  async function invalidHash(value, message) {
    await input.fill(value);
    await button('Recover from hash').click();
    await message.waitFor();
    await page.clock.fastForward(6_100);
    assert.equal(await message.isVisible(), true);
  }

  await button('Approve USDC').click();
  const invalid = page.getByText('Enter the confirmed transaction hash.');
  await invalidHash('invalid', invalid);
  await page.evaluate(() => { window.testBridgeRpc = async () => { throw new Error('RPC offline'); }; });
  await page.clock.fastForward(6_100);
  await page.getByText(/Could not verify the saved transfer/).waitFor();
  assert.equal(await input.count(), 0);
  assert.equal(await invalid.count(), 0);
  await page.evaluate(() => { delete window.testBridgeRpc; sessionStorage.approved = 'yes'; });
  await page.clock.fastForward(6_100);
  await button('Deposit USDC').waitFor();
  assert.equal(await input.count(), 0);
  assert.equal(await invalid.count(), 0);

  await button('Deposit USDC').click();
  const incomplete = page.getByText('Enter the missing Arc transaction hash.');
  await invalidHash('0x1234', incomplete);
  await page.evaluate(() => { sessionStorage.deposited = 'yes'; });
  await page.clock.fastForward(6_100);
  await page.getByText(/Waiting for Circle’s attestation/).waitFor();
  assert.equal(await input.count(), 0);
  assert.equal(await incomplete.count(), 0);
  await page.clock.fastForward(6_100);
  await button('Review claim').waitFor();
  assert.deepEqual(await prompts(), ['approve', 'deposit']);
});

test('polling clears a lost wallet reply only after the deposit is recovered', async t => {
  const { page, button, prompts } = await externalFunding(t);
  await page.clock.install();
  await button('Approve USDC').click();
  await page.getByText(/Waiting for the original USDC approval/).waitFor();
  await page.evaluate(() => { sessionStorage.approved = 'yes'; });
  await page.clock.fastForward(6_100);
  await button('Deposit USDC').click();
  await page.getByLabel('Original Arc transaction hash').waitFor();
  const warning = page.getByText(/Check the original request in your wallet/);
  await warning.waitFor();
  await page.evaluate(() => { sessionStorage.deposited = sessionStorage.circleOffline = 'yes'; });
  await page.clock.fastForward(6_100);
  await page.getByText(/Waiting for Circle’s attestation/).waitFor();
  await page.clock.fastForward(6_100);
  await page.getByText('Showing your saved transfer.').waitFor();
  assert.equal(await warning.isVisible(), true);
  await page.evaluate(() => { delete sessionStorage.circleOffline; });
  await page.clock.fastForward(6_100);
  await button('Review claim').waitFor();
  assert.equal(await warning.count(), 0);
  assert.deepEqual(await prompts(), ['approve', 'deposit']);
});

test('a provider abort after handoff keeps the original approval pending through reload', async t => {
  const { page, button, prompts } = await externalFunding(t);
  await page.evaluate(() => { window.signing.lostApproval = 'abort'; });
  await button('Approve USDC').click();
  await page.getByLabel('Original Arc transaction hash').waitFor();
  const message = await page.getByRole('alert').innerText();
  assert.match(message, /Check the original request in your wallet/);
  assert.doesNotMatch(message, /canceled|declined|private fixture/i);
  const saved = await page.evaluate(key => localStorage.getItem(key), arcKey);
  assert.equal(JSON.parse(saved).approval.hash, undefined);
  await page.reload();
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await page.getByLabel('Original Arc transaction hash').waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), saved);
  assert.deepEqual(await prompts(), ['approve']);
  assert.equal(await button('Approve USDC').count(), 0);
});

test('a viem wrapper preserves the difference between a refusal and a lost approval reply', async t => {
  const { page, button, prompts } = await externalFunding(t);
  const draft = await page.evaluate(key => localStorage.getItem(key), arcKey);
  await page.evaluate(() => { window.signing.wrappedApprovalError = 4001; });
  await button('Approve USDC').click();
  await page.getByText('Wallet request declined.').waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), arcKey), draft);

  await page.evaluate(() => { window.signing.wrappedApprovalError = 5000; });
  await button('Approve USDC').click();
  await page.getByLabel('Original Arc transaction hash').waitFor();
  await page.getByText(/Check the original request in your wallet/).waitFor();
  assert.equal(await page.getByText(/Wallet request (canceled|declined)/).count(), 0);
  assert.deepEqual(await prompts(), ['approve', 'approve']);
  assert.equal(await button('Approve USDC').count(), 0);
});

for (const code of [5000, 53]) {
  test('an injected wallet error with code ' + code + ' leaves the original approval pending', async t => {
    const { page, button, prompts } = await externalFunding(t);
    await page.evaluate(code => { Object.assign(window.signing, { approvalError: code, rpcCode: 4001 }); }, code);
    await button('Approve USDC').click();
    await page.getByLabel('Original Arc transaction hash').waitFor();
    assert.deepEqual(await prompts(), ['approve']);
    assert.equal(await button('Approve USDC').count(), 0);
  });
}

for (const request of ['transaction', 'permission']) {
  test('ending the session after the final access check prevents the ' + request + ' prompt', async t => {
    const { page, button, prompts } = await externalFunding(t);
    if (request === 'permission') {
      await page.evaluate(() => { window.signing.accountAccess = 'hidden'; });
      await button('Approve USDC').click();
      await button('Review wallet access').waitFor();
    }
    await page.evaluate(request => {
      const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
      window.signing.onChainRead = () => {
        if (request === 'transaction' && !JSON.parse(localStorage.getItem(key)).approval) return;
        delete window.signing.onChainRead;
        // Disconnect between the resolved access check and the caller resuming.
        queueMicrotask(() => queueMicrotask(window.signing.suspend));
      };
    }, request);
    await button(request === 'permission' ? 'Review wallet access' : 'Approve USDC').click();
    await button('Reconnect to Miden').waitFor();
    assert.deepEqual(await prompts(), []);
    await button('Reconnect to Miden').click();
    await button('View deposit').click();
    await button('Approve USDC').waitFor();
    assert.deepEqual(await prompts(), []);
  });
}

test('a wallet permission refusal releases only the unsent approval and never retries on reconnect or switch', async t => {
  const { page, button, prompts } = await externalFunding(t);
  await page.evaluate(() => { window.signing.unauthorized = true; });
  await button('Approve USDC').click();
  await page.getByText(/did not authorize this account on Arc Testnet/).waitFor();
  assert.deepEqual(await prompts(), ['approve']);
  assert.equal(await page.getByLabel('Original Arc transaction hash').count(), 0);
  await button('Review wallet access').click();
  await page.waitForFunction(() => JSON.parse(sessionStorage.prompts).includes('access'));
  await button('Review wallet access').waitFor({ state: 'detached' });
  assert.deepEqual(await prompts(), ['approve', 'access']);

  await page.evaluate(() => { Object.assign(window.signing, { unauthorized: true, switchDuringAccess: true }); });
  await button('Approve USDC').click();
  await button('Review wallet access').click();
  await page.getByText(/Select the original account on Arc Testnet/).waitFor();
  await button('Approve USDC').click();
  await page.getByText(/Select the original account on Arc Testnet/).waitFor();
  assert.deepEqual(await prompts(), ['approve', 'access', 'approve', 'access']);

  await page.evaluate(() => { delete window.signing.activeAddress; });
  await button('Approve USDC').click();
  await page.getByText(/Waiting for the original USDC approval/).waitFor();
  assert.deepEqual(await prompts(), ['approve', 'access', 'approve', 'access', 'approve']);
});

test('wallet access can be restored when accounts are hidden, without submitting the reviewed transaction', async t => {
  const { page, button, prompts } = await externalFunding(t);
  const expected = [];
  for (const access of ['hidden', 'denied']) {
    await page.evaluate(access => { window.signing.accountAccess = access; }, access);
    await button('Approve USDC').click();
    await button('Review wallet access').waitFor();
    assert.deepEqual(await prompts(), expected);
    await button('Review wallet access').click();
    expected.push('access');
    await page.waitForFunction(count => JSON.parse(sessionStorage.prompts ?? '[]').length === count, expected.length);
    await button('Review wallet access').waitFor({ state: 'detached' });
    assert.deepEqual(await prompts(), expected);
  }
  await button('Approve USDC').click();
  await page.getByText(/Waiting for the original USDC approval/).waitFor();
  assert.deepEqual(await prompts(), ['access', 'access', 'approve']);
});
