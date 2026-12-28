import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteId } from '../../bridge/tests/arc-fixture.ts';
import { arcKey, savedArcFixture } from './dynamic/funding-fixture.mjs';

const claimKey = arcKey + '/claim/' + noteId;

async function deliveredClaim(t, { embedded = false, proving } = {}) {
  const fixture = await savedArcFixture(t, { embedded });
  const { page, button } = fixture;
  if (proving) await page.getByLabel('Transaction proving').selectOption(proving);
  await fixture.seed();
  const reservation = () => page.evaluate(id => localStorage.getItem(id), claimKey);
  async function reload() {
    await page.reload();
    await button('Connect to Miden').click();
    await button('View deposit').click();
  }
  return { ...fixture, reservation, reload };
}

test('closing Dynamic verification frees only the unsigned claim and a lost reply stays reserved', async t => {
  const { page, button, prompts, challenge, claimFromDashboard, reservation, reload } = await deliveredClaim(t, { embedded: true });
  await page.evaluate(() => { window.signing.claimMfa = true; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await challenge.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('alert').filter({ hasText: /Wallet request canceled/ }).waitFor();
  assert.deepEqual(await prompts(), []);
  assert.equal(await reservation(), null);
  await reload();
  assert.equal(await page.locator('#saved-operations .saved-operation').count(), 0);
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);
});

test('expiry during sync or Dynamic verification frees a fresh claim, while expiry after signing keeps it reserved', async t => {
  const { page, button, prompts, sign, reservation, reload } = await deliveredClaim(t, { embedded: true });
  const saved = page.locator('#saved-operations .saved-operation');
  for (const boundary of ['sync', 'before', 'after']) {
    await page.evaluate(boundary => {
      window.signing.claimMfa = true;
      window.signing.expireClaim = boundary;
    }, boundary);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    if (boundary !== 'sync') await sign();
    const signed = boundary === 'after';
    const error = page.getByRole('alert').filter({ hasText: /review expired/i });
    await error.waitFor();
    assert.match(await error.innerText(), signed ? /Check the original claim in Fund account/ : /Prepare the transaction again/);
    if (signed) assert.doesNotMatch(await error.innerText(), /Prepare the transaction again/);
    assert.deepEqual(await prompts(), signed ? ['claim'] : []);
    assert.equal(Boolean(await reservation()), signed);
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some(id => id.startsWith('gotty:operations/'))), signed);
    await reload();
    if (signed) await saved.waitFor();
    assert.equal(await saved.count(), signed ? 1 : 0);
  }
  await page.getByText(/Checking the original claim/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.deepEqual(await prompts(), ['claim']);
});

test('a resumed funding claim that expires still points to the original claim', async t => {
  const { page, button, prompts, reservation } = await deliveredClaim(t, { proving: 'local' });
  await page.evaluate(() => { window.signing.expireClaim = 'resume'; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await button('Resume signed approval').click();
  const error = page.getByRole('alert').filter({ hasText: /review expired/i });
  await error.waitFor();
  assert.deepEqual(await prompts(), ['claim']);
  assert.equal(await page.evaluate(() => window.signing.submissions), 0);
  assert.ok(await reservation());
  assert.match(await error.innerText(), /Check the original claim in Fund account/);
  assert.doesNotMatch(await error.innerText(), /Prepare the transaction again/);
});

test('canceling a claim before wallet handoff releases it even after MFA, while canceling at the signer keeps it reserved', async t => {
  const { page, button, prompts, reservation, reload, sign } = await deliveredClaim(t, { embedded: true });
  for (const stage of ['height', 'wallet', 'verified', 'signer']) {
    await page.evaluate(stage => {
      window.signing.pauseClaim = stage;
      window.signing.claimMfa = stage === 'verified';
    }, stage);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    if (stage === 'verified') await sign();
    await page.waitForFunction(() => !!window.signing.cancelClaim);
    assert.ok(await reservation());
    await page.getByRole('dialog', { name: 'Claim note' }).getByRole('button', { name: 'Cancel' }).click();
    const started = stage === 'signer';
    if (started) await page.getByRole('alert').filter({ hasText: /Check the original claim in Fund account/ }).waitFor();
    else await page.waitForFunction(id => !localStorage.getItem(id) &&
      !Object.keys(localStorage).some(key => key.startsWith('gotty:operations/')), claimKey);
    assert.equal(Boolean(await reservation()), started);
    assert.deepEqual(await prompts(), started ? ['claim'] : []);
    assert.equal(await page.evaluate(() => window.signing.submissions), 0);
    await reload();
  }
  await page.getByText(/Checking the original claim/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.deepEqual(await prompts(), ['claim']);
});

test('reconnecting after a session ends allows a new review only before wallet handoff', async t => {
  const { page, button, prompts, reservation, sign, challenge } = await deliveredClaim(t, { embedded: true });
  for (const stage of ['wallet', 'mfa', 'verified', 'signer']) {
    await page.evaluate(stage => {
      window.signing.pauseClaim = stage;
      window.signing.claimMfa = stage === 'mfa' || stage === 'verified';
    }, stage);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    if (stage === 'verified') await sign();
    if (stage === 'mfa') await challenge.waitFor();
    else await page.waitForFunction(() => !!window.signing.cancelClaim);
    const saved = await reservation();
    assert.ok(saved);
    await page.evaluate(() => window.signing.endSession());
    await button('Reconnect to Miden').click();
    await button('View deposit').click();
    if (stage === 'signer') {
      await page.getByText(/Checking the original claim/).waitFor();
      assert.equal(await reservation(), saved);
      assert.equal(await button('Review claim').count(), 0);
    } else {
      await button('Review claim').waitFor();
      assert.equal(await reservation(), null);
    }
    assert.deepEqual(await prompts(), stage === 'signer' ? ['claim'] : []);
    assert.equal(await page.evaluate(() => window.signing.submissions), 0);
  }
});

for (const provider of ['viem', 'WalletConnect']) {
  test('a lost ' + provider + ' reply never reads as an expired claim or a refusal', async t => {
    const { page, button, prompts, reservation, reload } = await deliveredClaim(t);
    await page.evaluate(name => { window.signing.lostWalletReply = name; }, provider);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    const message = await page.getByRole('alert').innerText();
    assert.match(message, /Check the original request in your wallet/);
    assert.doesNotMatch(message, /expired|canceled|private fixture/i);
    const saved = await reservation();
    assert.ok(saved);
    assert.equal(await page.evaluate(() => window.signing.submissions), 0);
    await reload();
    await page.getByText(/Checking the original claim/).waitFor();
    assert.equal(await reservation(), saved);
    assert.equal(await button('Review claim').count(), 0);
    assert.deepEqual(await prompts(), ['claim']);
  });
}

for (const stage of ['proving', 'submitting']) {
  test('a Miden timeout while ' + stage + ' checks transaction status without asking for wallet action', async t => {
    const { page, button, prompts, reservation, reload } = await deliveredClaim(t);
    await page.evaluate(step => { window.signing.claimTimeout = step; }, stage);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    const message = await page.getByRole('alert').innerText();
    assert.match(message, /Checking its status/);
    assert.doesNotMatch(message, /wallet|expired|canceled|private fixture/i);
    const saved = await reservation();
    assert.ok(saved);
    assert.equal(await page.evaluate(() => window.signing.submissions), stage === 'submitting' ? 1 : 0);
    await reload();
    await page.getByText(/Checking the original claim/).waitFor();
    assert.equal(await reservation(), saved);
    assert.equal(await button('Review claim').count(), 0);
    assert.deepEqual(await prompts(), ['claim']);
  });
}

test('a failed pre-signing height check lets the user review the claim again after a reload', async t => {
  const { page, button, prompts, reservation, reload } = await deliveredClaim(t);
  await page.evaluate(() => { window.signing.heightUnavailable = true; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByRole('alert').filter({ hasText: /current Miden block before signing/ }).waitFor();
  assert.deepEqual(await prompts(), []);
  assert.equal(await reservation(), null);
  await reload();
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  assert.deepEqual(await prompts(), ['claim']);
});

test('only an account read failure before signing lets the user review a funded claim again', async t => {
  const { page, button, prompts, reservation, reload } = await deliveredClaim(t);
  for (const stage of ['before', 'after']) {
    await page.evaluate(stage => { window.signing.walletCheck = stage; }, stage);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    const message = stage === 'before' ? /verify the wallet before signing/ : /Check the status of any pending request before signing again/;
    await page.getByRole('alert').filter({ hasText: message }).waitFor();
    assert.equal(Boolean(await reservation()), stage === 'after');
    assert.deepEqual(await prompts(), stage === 'before' ? [] : ['claim']);
    assert.equal(await page.evaluate(() => window.signing.submissions), 0);
    await reload();
  }
  await page.getByText(/Checking the original claim/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.deepEqual(await prompts(), ['claim']);
});

test('a claim without a transaction ID can reopen after verified owner abandonment and a fresh deposit check', async t => {
  const { page, button, dialog, prompts, reservation } = await deliveredClaim(t);
  await page.evaluate(() => { window.signing.claimTimeout = 'proving'; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  const original = await reservation();
  assert.equal(JSON.parse(original).txId, undefined);
  assert.equal(await page.evaluate(() => window.signing.submissions), 0);

  await page.reload();
  await button('Connect to Miden').click();
  await button('Select for candidate recovery').click();
  await button('Inspect candidate').click();
  await page.getByLabel(/I accept that Guardian/).check();
  await button('Request abandonment with owner wallet').click();
  await button('Check candidate status').click();
  await page.getByText(/checking the candidate during quarantine/).waitFor();
  await page.evaluate(() => { window.signing.candidateStatus = 'abandoned'; });
  await button('Check candidate status').click();
  await page.getByText(/Guardian confirmed abandonment of this exact candidate/).waitFor();

  await page.reload();
  await page.evaluate(() => { window.signing.candidateStatus = 'abandoned'; window.signing.attempts = 1; });
  await button('Connect to Miden').click();
  await button('View deposit').click();
  const review = button('Review new claim');
  // Change the answer as the click reaches React. An earlier change can be
  // picked up by the background status read and remove the action entirely.
  await review.evaluate(node => node.addEventListener('click', () => {
    window.signing.candidateStatus = 'retained';
  }, { once: true }));
  await review.click();
  await dialog.getByText(/Check the original claim before continuing/).waitFor();
  await dialog.getByText(/Checking the original claim/).waitFor();
  assert.equal(await reservation(), original);
  assert.equal(await review.count(), 0);
  await page.evaluate(() => { window.signing.candidateStatus = 'abandoned'; });
  await button('Check status').click();
  await review.click();
  await button('Authorize with wallet').waitFor();
  assert.equal(await page.evaluate(() => window.signing.inspections ?? 0), 0);
  assert.equal(await reservation(), null);
  assert.deepEqual(await prompts(), ['claim', 'abandon']);
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  assert.deepEqual(await prompts(), ['claim', 'abandon', 'claim']);
  assert.equal(await page.evaluate(() => window.signing.submissions), 1);
});

test('Review new claim rechecks the original execution and deposit before releasing a saved claim', async t => {
  const { page, button, dialog, prompts, reservation } = await deliveredClaim(t);
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  const original = await reservation();
  await page.reload();
  await page.evaluate(proposalId => {
    window.signing.previousClaim = { proposalId, status: 'expired' };
    window.signing.attempts = 1; // Give the next review a distinct proposal ID.
  }, JSON.parse(original).proposalId);
  await button('Connect to Miden').click();
  await button('View deposit').click();
  const review = button('Review new claim');
  await review.evaluate(node => node.addEventListener('click', () => {
    window.signing.previousClaim.status = 'pending';
  }, { once: true }));
  await review.click();
  await dialog.getByText(/Check the original claim before continuing/).waitFor();
  await dialog.getByText(/Checking the original claim/).waitFor();
  assert.equal(await review.count(), 0);
  assert.equal(await reservation(), original);

  await page.evaluate(() => {
    window.signing.previousClaim.status = 'replaced';
    sessionStorage.circleOffline = 'yes';
  });
  await button('Check status').click();
  await review.click();
  await dialog.getByRole('alert').filter({ hasText: /Could not verify the previous claim and deposit/ }).waitFor();
  assert.equal(await reservation(), original);
  assert.deepEqual(await prompts(), ['claim']);
  assert.equal(await page.evaluate(() => window.signing.attempts), 1);

  await page.evaluate(() => { delete sessionStorage.circleOffline; });
  await review.click();
  await button('Authorize with wallet').waitFor();
  assert.equal(await reservation(), null);
  assert.deepEqual(await prompts(), ['claim']);
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  assert.notEqual(JSON.parse(await reservation()).proposalId, JSON.parse(original).proposalId);
  assert.deepEqual(await prompts(), ['claim', 'claim']);
  assert.equal(await page.evaluate(() => window.signing.submissions), 1);
});

test('a different claim reservation during Dynamic verification stops the spending signature', async t => {
  const { page, button, prompts, challenge, sign, reservation } = await deliveredClaim(t, { embedded: true });
  await page.evaluate(() => { window.signing.claimMfa = true; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await challenge.waitFor();
  const other = await page.evaluate(id => {
    const raw = JSON.stringify({ ...JSON.parse(localStorage.getItem(id)), proposalId: '0x' + '1'.repeat(64) });
    localStorage.setItem(id, raw);
    return raw;
  }, claimKey);
  await sign();
  await page.getByRole('alert').filter({ hasText: /saved attempt/ }).waitFor();
  assert.equal(await reservation(), other);
  assert.deepEqual(await prompts(), []);
});

for (const delayed of [false, true]) {
  test('a claim error arriving ' + (delayed ? 'after' : 'before') + ' another tab archives belongs only to that note', async t => {
    const { page, button, dialog, prompts } = await deliveredClaim(t);
    await page.evaluate(delayed => { window.signing.consumed = true; window.signing.delayClaimReview = delayed; }, delayed);
    await button('Review claim').click();
    if (delayed) await page.waitForFunction(() => window.signing.finishClaimReview);
    else await dialog.getByText(/This note has already been claimed/).waitFor();

    const other = await page.context().newPage();
    const click = name => other.getByRole('button', { name, exact: true }).click();
    await other.goto(page.url());
    await click('Connect to Miden');
    await click('View deposit');
    await click('Archive transfer');
    await click('Confirm archive');
    const amount = dialog.getByLabel('Amount (USDC)');
    await amount.waitFor();
    if (delayed) await page.evaluate(() => window.signing.finishClaimReview());
    await amount.fill('1');
    assert.equal(await dialog.getByRole('alert').count(), 0);
    assert.deepEqual(await prompts(), []);
  });
}

test('a failed claim does not mask a new deposit error in the same dialog', async t => {
  const { page, button, dialog, prompts, archive } = await deliveredClaim(t);
  await page.evaluate(() => { window.signing.consumed = true; });
  await button('Review claim').click();
  await dialog.getByText(/This note has already been claimed/).waitFor();
  await archive();
  assert.equal(await dialog.getByRole('alert').count(), 0);
  await dialog.getByLabel('Amount (USDC)').fill('1.0000001');
  await button('Review deposit').click();
  await dialog.getByRole('alert').filter({ hasText: /at most 6 decimal places/ }).waitFor();
  assert.deepEqual(await prompts(), []);
});

for (const [record, prefix] of [['operation', 'gotty:operations/'], ['claim', claimKey]]) {
  test('an unsaved ' + record + ' cannot strand a funded note before signing', async t => {
    const { page, button, prompts, reservation, reload } = await deliveredClaim(t);
    await button('Review claim').click();
    await page.evaluate(prefix => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (id, value) {
        if (id.startsWith(prefix)) throw new DOMException('Full', 'QuotaExceededError');
        set.call(this, id, value);
      };
    }, prefix);
    await button('Authorize with wallet').click();
    await page.getByText(new RegExp('Unable to save the ' + record + '.*browser storage')).waitFor();
    assert.deepEqual(await prompts(), []);
    assert.equal(await reservation(), null);
    await reload();
    await button('Review claim').waitFor();
    assert.equal(await page.locator('#saved-operations .saved-operation').count(), 0);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    await page.getByText(/Checking the original claim/).waitFor();
    assert.deepEqual(await prompts(), ['claim']);
  });
}
