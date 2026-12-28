import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256 } from 'viem';
import { dynamicFixture } from './dynamic/fixture.mjs';

async function externalFunding(t) {
  const { page, origin, button } = await dynamicFixture(t);
  page.setDefaultTimeout(7500);
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  await page.goto(origin + '?external&bridge');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('1');
  await button('Review deposit').click();
  await button('Approve USDC').waitFor();
  return { page, button, prompts };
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

async function embeddedFunding(t) {
  const fixture = await dynamicFixture(t);
  const { page, origin, button } = fixture;
  page.setDefaultTimeout(10000);
  const broadcasts = [];
  const hash = keccak256('0x1234');
  await page.route('https://rpc.testnet.arc.io/**', async route => {
    const { method, id } = route.request().postDataJSON();
    const results = {
      eth_chainId: '0x4cef52', eth_getTransactionCount: '0x1', eth_estimateGas: '0xc350', eth_getBalance: '0x1bc16d674ec80000',
      eth_getBlockByNumber: { number: '0xa', baseFeePerGas: '0x3b9aca00', transactions: [] },
      eth_maxPriorityFeePerGas: '0x3b9aca00', eth_sendRawTransaction: hash,
    };
    if (method === 'eth_sendRawTransaction') broadcasts.push(await page.evaluate(() => {
      const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
      return JSON.parse(localStorage.getItem(key))?.approval?.hash;
    }));
    await route.fulfill({ json: { id, jsonrpc: '2.0', result: results[method] } });
  });
  await page.goto(origin + '?bridge');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('1');
  await button('Review deposit').click();
  await button('Approve USDC').click();
  await page.getByText('Maximum Arc gas').waitFor();
  return { ...fixture, broadcasts, hash };
}

test('switching wallet during funding MFA invalidates the late verification before signing', async t => {
  const { page, button, sign, challenge, broadcasts } = await embeddedFunding(t);
  await page.evaluate(() => { window.setup.delaySigning = true; });
  await button('Sign approval').click();
  await sign();
  await page.evaluate(() => {
    window.signing.otherWallet = '0x' + '99'.repeat(20);
    window.signing.updateUser({ sessionId: 'replacement' });
  });
  await challenge.waitFor({ state: 'detached' });
  await button('Connect to Miden').waitFor();
  await page.waitForFunction(async () => !(await navigator.locks.query()).held.some(lock => lock.name.endsWith('/prompt')));
  await page.evaluate(() => window.setup.releaseSigning());
  await page.waitForFunction(() => window.setup.verifiedArc);
  assert.deepEqual(broadcasts, []);
  assert.equal(await page.evaluate(() => sessionStorage.prompts), undefined);
  assert.equal(await page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => key.startsWith('gotty:arc-testnet/'));
    return JSON.parse(localStorage.getItem(key)).approval;
  }), undefined);
});

test('disconnecting during local signing releases the unsent attempt and discards the late signature', async t => {
  const { page, button, sign, broadcasts } = await embeddedFunding(t);
  await page.evaluate(() => { window.signing.delayLocalSignature = true; });
  await button('Sign approval').click();
  await sign();
  await page.waitForFunction(() => !!window.signing.returnLocalSignature);
  await page.evaluate(() => window.signing.suspend());
  await button('Reconnect to Miden').click();
  await button('View deposit').click();
  await button('Edit amount').click();
  await button('Review deposit').waitFor();
  await page.evaluate(() => window.signing.returnLocalSignature());
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['sign']);
  assert.deepEqual(broadcasts, []);
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('gotty:arc-testnet/'))), false);
});

test('Fund account shows embedded Arc gas and saves the hash before broadcasting once', async t => {
  const { page, button, sign, broadcasts, hash } = await embeddedFunding(t);
  await button('Cancel').click();
  assert.deepEqual(broadcasts, []);
  await button('Approve USDC').click();
  await button('Sign approval').click();
  await sign();
  await page.getByText(/Waiting for the original USDC approval/).waitFor();
  assert.deepEqual(broadcasts, [hash]);
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['sign']);
});
