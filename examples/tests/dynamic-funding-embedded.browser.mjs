import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256 } from 'viem';
import { sepolia } from 'viem/chains';
import { sender } from '../../bridge/tests/arc-fixture.ts';
import { fixture as circleFixture } from '../../bridge/tests/cctp-fixture.ts';
import { fixture as epochFixture } from '../../bridge/tests/epoch-fixture.ts';
import { dynamicFixture } from './dynamic/fixture.mjs';
import { arcKey, sepoliaFunding } from './dynamic/funding-fixture.mjs';

const gasEstimate = {
  eth_estimateGas: '0xc350', eth_getBalance: '0x1bc16d674ec80000',
  eth_getBlockByNumber: { number: '0xa', baseFeePerGas: '0x3b9aca00', transactions: [] },
  eth_maxPriorityFeePerGas: '0x3b9aca00',
};

function savedApproval(page) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key)).approval, arcKey);
}

async function embeddedFunding(t) {
  const fixture = await dynamicFixture(t);
  const { page, origin, button } = fixture;
  page.setDefaultTimeout(10000);
  const broadcasts = [];
  const rpc = { nonce: 1, reads: [] };
  const hash = keccak256('0x1234');
  await page.route('https://rpc.testnet.arc.io/**', async route => {
    const { method, id, params } = route.request().postDataJSON();
    if (method === 'eth_getTransactionCount') {
      rpc.reads.push(params);
      if (rpc.afterSave && (await savedApproval(page))?.hash) rpc.nonce = rpc.afterSave;
      if (rpc.offline) return route.fulfill({ json: { id, jsonrpc: '2.0', error: { code: -32000, message: 'Unavailable' } } });
    }
    const results = {
      eth_chainId: '0x4cef52', eth_getTransactionCount: '0x' + rpc.nonce.toString(16),
      ...gasEstimate, eth_sendRawTransaction: hash,
    };
    if (method === 'eth_sendRawTransaction') {
      broadcasts.push((await savedApproval(page))?.hash);
      if (rpc.lostReply) return route.fulfill({ json: { id, jsonrpc: '2.0', error: { code: 4001, message: 'private fixture' } } });
    }
    await route.fulfill({ json: { id, jsonrpc: '2.0', result: results[method] } });
  });
  await page.goto(origin + '?bridge');
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('1');
  await button('Review deposit').click();
  await button('Approve USDC').click();
  await page.getByText('Maximum Arc gas').waitFor();
  return { ...fixture, broadcasts, hash, rpc };
}

for (const provider of ['Circle', 'Epoch']) {
  for (const stage of ['gas review', 'verification']) {
    test(provider + ' expiry during embedded ' + stage + ' stops before requesting a code or signature', async t => {
      const f = provider === 'Circle' ? circleFixture(0) : epochFixture();
      const { page, button, challenge } = await sepoliaFunding(t, f, { embedded: true });
      const requests = [];
      await page.route(sepolia.rpcUrls.default.http[0] + '/**', async route => {
        const { method, id } = route.request().postDataJSON();
        requests.push(method);
        const results = { ...gasEstimate, eth_chainId: '0xaa36a7', eth_getTransactionCount: '0x1' };
        await route.fulfill({ json: { id, jsonrpc: '2.0', result: results[method] } });
      });
      await page.clock.install();
      await page.evaluate(() => { window.setup.signingMethod = 'email'; });
      await button('Approve USDC').click();
      await button('Sign approval').waitFor();
      if (stage === 'verification') {
        await button('Sign approval').click();
        await button('Send code').waitFor();
      }

      await page.clock.fastForward(121_000);
      if (provider === 'Circle') f.state.secondsRemaining = 0;
      else f.state.timestamp += 121;
      await button(stage === 'gas review' ? 'Sign approval' : 'Send code').click();
      const next = button('New quote');
      const unexpected = stage === 'gas review' ? challenge : challenge.getByLabel('Verification code');
      await next.or(unexpected).waitFor();
      assert.equal(await challenge.count(), 0);
      assert.equal(await next.count(), 1);
      assert.deepEqual(await page.evaluate(() => [window.setup.emails, sessionStorage.getItem('prompts')]), [0, null]);
      assert.ok(!requests.includes('eth_sendRawTransaction'));
    });
  }
}

for (const method of ['email', 'passkey']) {
  test('embedded funding uses the selected ' + method + ' credential for one wallet signature', async t => {
    const { page, button, sign, broadcasts, hash } = await embeddedFunding(t);
    await page.evaluate(method => { window.setup.signingMethod = method; }, method);
    await button('Sign approval').click();
    if (method === 'email') await button('Send code').click();
    else await page.getByText('Approve the signature with your passkey.').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.prompts), undefined);
    assert.equal(await savedApproval(page), undefined);
    await sign({ passkey: method === 'passkey' });
    await page.getByText(/Waiting for the original USDC approval/).waitFor();
    assert.equal(await page.evaluate(() => window.setup.emails), method === 'email' ? 1 : 0);
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['sign']);
    assert.deepEqual(broadcasts, [hash]);
  });
}

for (const stage of ['gas review', 'local signing']) {
  test('embedded funding discards a stale nonce during ' + stage + ' and allows a new review', async t => {
    const { page, button, sign, broadcasts, rpc, hash } = await embeddedFunding(t);
    await page.clock.setFixedTime(new Date('2026-01-01T00:00:24Z'));
    const signing = stage === 'local signing';
    if (signing) await page.evaluate(() => { window.signing.delayLocalSignature = true; });
    else rpc.nonce++;
    await button('Sign approval').click();
    await sign();
    if (signing) {
      await page.waitForFunction(() => !!window.signing.returnLocalSignature);
      rpc.nonce--;
      await page.evaluate(() => {
        window.signing.delayLocalSignature = false;
        window.signing.returnLocalSignature();
      });
    }
    await page.getByText(/Pending transactions changed/).waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]')), signing ? ['sign'] : []);
    assert.deepEqual(broadcasts, []);
    assert.equal(await savedApproval(page), undefined);
    // A retry needs a fresh authenticator code.
    await page.clock.setFixedTime(new Date('2026-01-01T00:00:30Z'));
    await button('Approve USDC').click();
    await button('Sign approval').click();
    await sign();
    await page.getByText(/Waiting for the original USDC approval/).waitFor();
    assert.deepEqual(broadcasts, [hash]);
    assert.deepEqual(await page.evaluate(() => window.signing.localNonces), signing ? [1, 0] : [2]);
    for (const [address, block] of rpc.reads) assert.deepEqual([address.toLowerCase(), block], [sender.toLowerCase(), 'pending']);
  });
}

test('an embedded broadcast error preserves the signed hash and never looks like a wallet refusal', async t => {
  const { page, button, sign, broadcasts, hash, rpc } = await embeddedFunding(t);
  rpc.lostReply = true;
  await page.evaluate(() => {
    window.testBridgeRpc = () => {
      window.signing.checkingDeposit = true;
      return new Promise(() => {});
    };
  });
  await button('Sign approval').click();
  await sign();
  await page.waitForFunction(() => window.signing.checkingDeposit);
  const message = await page.getByRole('alert').innerText();
  assert.match(message, /Check the saved transaction/);
  assert.doesNotMatch(message, /canceled|declined|private fixture/i);
  assert.equal((await savedApproval(page)).hash, hash);
  assert.deepEqual(broadcasts, [hash]);
  assert.equal(await button('Approve USDC').count(), 0);
  assert.equal(await button('Edit amount').count(), 0);
  const link = page.getByRole('link', { name: 'View approval' });
  assert.equal(await link.getAttribute('href'), 'https://explorer.testnet.arc.io/tx/' + hash);
});

test('a failed nonce check before signing leaves the draft available', async t => {
  const { page, button, sign, broadcasts, rpc } = await embeddedFunding(t);
  rpc.offline = true;
  await button('Sign approval').click();
  await sign();
  await page.getByText(/Could not check pending transactions/).waitFor();
  await button('Approve USDC').waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.prompts), undefined);
  assert.equal(await savedApproval(page), undefined);
  assert.deepEqual(broadcasts, []);
});

test('an embedded signer in another tab reserves the source account across recipients', async t => {
  const { page, origin, button, sign, broadcasts } = await embeddedFunding(t);
  const other = await page.context().newPage();
  await other.goto(origin);
  await other.evaluate(key => new Promise(resolve => {
    navigator.locks.request(key, () => new Promise(release => { window.release = release; resolve(); }));
  }), 'gotty:embedded/5042002/' + sender.toLowerCase());
  await button('Sign approval').click();
  await sign();
  await page.getByText(/Another transaction is open/).waitFor();
  await other.evaluate(() => window.release());
  assert.equal(await page.evaluate(() => sessionStorage.prompts), undefined);
  assert.equal(await savedApproval(page), undefined);
  assert.deepEqual(broadcasts, []);
});

test('a nonce change after saving the signed hash stops broadcast and preserves the checkpoint', async t => {
  const { page, button, sign, broadcasts, hash, rpc } = await embeddedFunding(t);
  rpc.afterSave = 2;
  await button('Sign approval').click();
  await sign();
  await page.getByText(/Check the saved transaction/).waitFor();
  assert.equal((await savedApproval(page)).hash, hash);
  assert.deepEqual(broadcasts, []);
});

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
  assert.equal(await savedApproval(page), undefined);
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
