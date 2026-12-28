import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareArcDeposit } from '../../bridge/src/index.ts';
import { arcFixture, depositHash, sender, recipient } from '../../bridge/tests/arc-fixture.ts';
import { dynamicContext, dynamicFixture } from './dynamic/fixture.mjs';

const arcKey = 'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + recipient;
const conflict = /A funding request is open in another tab/;

async function fundingTabs(t) {
  const { context, origin } = await dynamicContext(t);
  context.setDefaultTimeout(15000);
  const unexpected = [];
  t.after(() => assert.deepEqual(unexpected, []));
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    unexpected.push('Unexpected external request');
    return route.abort();
  });
  return async query => {
    const page = await context.newPage();
    page.on('pageerror', error => unexpected.push(error.message));
    await page.goto(origin + query);
    const click = name => page.getByRole('button', { name, exact: true }).click();
    return { page, click };
  };
}

async function holdJournal(page) {
  await page.evaluate(key => new Promise(resolve => {
    navigator.locks.request(key, () => new Promise(release => { window.release = release; resolve(); }));
  }), arcKey);
}

test('Fund account prevents a second tab from dispatching or archiving a live approval and saves the late hash', async t => {
  const open = await fundingTabs(t);
  async function connect(reconnect = false) {
    const { page, click } = await open('?external&bridge');
    await click('Connect to Miden');
    await click(reconnect ? 'View deposit' : 'Fund account');
    if (!reconnect) {
      await page.getByLabel('Amount (USDC)').fill('1');
      await click('Review deposit');
    }
    await page.getByRole('button', { name: 'Approve USDC' }).waitFor();
    await page.evaluate(() => { window.signing.delayApproval = true; });
    return { page, click };
  }
  const first = await connect();
  const second = await connect(true);
  // Hold the journal lock until both tabs have competed for the prompt.
  await holdJournal(first.page);
  await Promise.all([first.click('Approve USDC'), second.click('Approve USDC')]);
  const other = await Promise.any([first, second].map(async tab => {
    await tab.page.getByText(conflict).waitFor();
    return tab;
  }));
  const wallet = other === first ? second : first;
  await first.page.evaluate(() => window.release());
  await wallet.page.waitForFunction(() => !!window.signing.returnApproval);
  await other.click('Archive transfer');
  await other.click('Confirm archive');
  await other.page.getByText(conflict).waitFor();
  await other.click('Keep tracking');
  await wallet.page.evaluate(() => window.signing.returnApproval());
  const prompts = await Promise.all([first, second].map(async ({ page }) => {
    await page.getByText(/Waiting for the original USDC approval/).waitFor();
    await page.getByRole('link', { name: 'View approval' }).waitFor();
    return page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  }));
  assert.deepEqual(prompts.flat(), ['approve']);
});

async function savedArcFixture(t, embedded = false) {
  const { page, origin, button, challenge, sign } = await dynamicFixture(t);
  page.setDefaultTimeout(10_000);
  const key = arcKey;
  await page.goto(origin + (embedded ? '?bridge' : '?external&bridge'));
  const prompts = () => page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]'));
  async function claimFromDashboard(expected) {
    await button('Claim').click();
    await button('Authorize with wallet').click();
    await page.getByRole('alert').filter({ hasText: expected }).waitFor();
  }
  const dialog = page.getByRole('dialog', { name: 'Fund account' });
  async function seed(record) {
    await page.evaluate(({ key, record, input }) => {
      localStorage.setItem(key, record);
      if (JSON.parse(record).deposit.hash) sessionStorage.deposited = 'yes';
      sessionStorage.depositData = input;
    }, { key, record, input: arcFixture().state.input });
    await button('Connect to Miden').click();
    await button('View deposit').click();
  }
  async function archive() {
    await button('Archive transfer').click();
    await button('Confirm archive').click();
    await button('Review deposit').waitFor();
  }
  async function resume() {
    await dialog.getByRole('button', { name: /Resume Arc Testnet USDC/ }).click();
  }
  return { page, key, button, dialog, prompts, claimFromDashboard, seed, archive, resume, challenge, sign };
}

const draft = prepareArcDeposit({ sender, recipient, amount: 1_000_000n });
const delivered = { ...draft, deposit: { afterBlock: '11', hash: depositHash } };

test('a second tab cannot save a competing claim before the first reservation is written', async t => {
  const open = await fundingTabs(t);
  async function prepare(offset) {
    const { page, click } = await open('?bridge');
    await page.evaluate(({ key, record, offset, input }) => {
      if (!offset) localStorage.setItem(key, record);
      sessionStorage.deposited = 'yes';
      sessionStorage.depositData = input;
      window.signing.attempts = offset; // The tabs prepare distinct proposals for the same note.
      window.signing.claimMfa = true;
    }, { key: arcKey, record: JSON.stringify(delivered), offset, input: arcFixture().state.input });
    await click('Connect to Miden');
    await click('Claim');
    return { page, click };
  }
  const first = await prepare(0);
  const second = await prepare(20);
  // Pause between the SDK saving its review and the demo reserving the note.
  await holdJournal(first.page);
  await first.click('Authorize with wallet');
  await first.page.waitForFunction(() => Object.keys(localStorage).some(id => id.startsWith('gotty:operations/')));
  await second.click('Authorize with wallet');
  await second.page.getByText(conflict).waitFor();
  const reviews = () => first.page.evaluate(() => Object.keys(localStorage).filter(id => id.startsWith('gotty:operations/')));
  assert.equal((await reviews()).length, 1);
  await first.page.evaluate(() => window.release());
  const challenge = first.page.getByRole('dialog', { name: 'Verify with Dynamic' });
  await challenge.getByRole('button', { name: 'Close' }).click();
  await first.page.getByRole('alert').filter({ hasText: /Wallet request canceled/ }).waitFor();
  assert.deepEqual(await reviews(), []);
  assert.equal(await first.page.evaluate(key => Object.keys(localStorage).some(id => id.startsWith(key + '/claim/')), arcKey), false);
  for (const { page } of [first, second]) assert.equal(await page.evaluate(() => sessionStorage.prompts), undefined);
});

test('closing Dynamic verification frees only the unsigned claim and a lost reply stays reserved', async t => {
  const { page, key, button, prompts, seed, challenge, claimFromDashboard } = await savedArcFixture(t, true);
  await seed(JSON.stringify(delivered));
  await page.evaluate(() => { window.signing.claimMfa = true; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await challenge.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('alert').filter({ hasText: /Wallet request canceled/ }).waitFor();
  assert.deepEqual(await prompts(), []);
  assert.equal(await page.evaluate(key => Object.keys(localStorage).some(id => id.startsWith(key + '/claim/')), key), false);
  await page.reload();
  await button('Connect to Miden').click();
  await button('View deposit').click();
  assert.equal(await page.locator('#saved-operations .saved-operation').count(), 0);
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);
});

test('expiry during sync or Dynamic verification frees a fresh claim, while expiry after signing keeps it reserved', async t => {
  const { page, key, button, prompts, seed, sign } = await savedArcFixture(t, true);
  const saved = page.locator('#saved-operations .saved-operation');
  await seed(JSON.stringify(delivered));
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
    assert.equal(await page.evaluate(key => Object.keys(localStorage).some(id => id.startsWith(key + '/claim/')), key), signed);
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some(id => id.startsWith('gotty:operations/'))), signed);
    await page.reload();
    await button('Connect to Miden').click();
    await button('View deposit').click();
    if (signed) await saved.waitFor();
    assert.equal(await saved.count(), signed ? 1 : 0);
  }
  await page.getByText(/Checking the original claim/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.deepEqual(await prompts(), ['claim']);
});

test('a resumed funding claim that expires still points to the original claim', async t => {
  const { page, key, button, prompts, seed } = await savedArcFixture(t);
  await page.getByLabel('Transaction proving').selectOption('local');
  await seed(JSON.stringify(delivered));
  await page.evaluate(() => { window.signing.expireClaim = 'resume'; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await button('Resume signed approval').click();
  const error = page.getByRole('alert').filter({ hasText: /review expired/i });
  await error.waitFor();
  assert.deepEqual(await prompts(), ['claim']);
  assert.equal(await page.evaluate(() => window.signing.submissions), 0);
  assert.equal(await page.evaluate(key => Object.keys(localStorage).some(id => id.startsWith(key + '/claim/')), key), true);
  assert.match(await error.innerText(), /Check the original claim in Fund account/);
  assert.doesNotMatch(await error.innerText(), /Prepare the transaction again/);
});

test('canceling a claim during the height read permits a new review, while canceling at the signer keeps it reserved', async t => {
  const { page, key, button, prompts, seed } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
  for (const stage of ['height', 'signer']) {
    await page.evaluate(stage => { window.signing.pauseClaim = stage; }, stage);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    await page.waitForFunction(() => !!window.signing.cancelClaim);
    const reserved = () => page.evaluate(key => Object.keys(localStorage).some(id => id.startsWith(key + '/claim/')), key);
    assert.ok(await reserved());
    await page.getByRole('dialog', { name: 'Claim note' }).getByRole('button', { name: 'Cancel' }).click();
    const started = stage === 'signer';
    if (started) await page.getByRole('alert').filter({ hasText: /Check the original claim in Fund account/ }).waitFor();
    else await page.waitForFunction(key => !Object.keys(localStorage).some(id =>
      id.startsWith(key + '/claim/') || id.startsWith('gotty:operations/')), key);
    assert.equal(await reserved(), started);
    assert.deepEqual(await prompts(), started ? ['claim'] : []);
    assert.equal(await page.evaluate(() => window.signing.submissions), 0);
    await page.reload();
    await button('Connect to Miden').click();
    await button('View deposit').click();
  }
  await page.getByText(/Checking the original claim/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.deepEqual(await prompts(), ['claim']);
});

test('a failed pre-signing height check lets the user review the claim again after a reload', async t => {
  const { page, key, button, prompts, seed } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
  await page.evaluate(() => { window.signing.heightUnavailable = true; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByRole('alert').filter({ hasText: /current Miden block before signing/ }).waitFor();
  assert.deepEqual(await prompts(), []);
  assert.equal(await page.evaluate(key => Object.keys(localStorage).some(id => id.startsWith(key + '/claim/')), key), false);
  await page.reload();
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  assert.deepEqual(await prompts(), ['claim']);
});

test('only an account read failure before signing lets the user review a funded claim again', async t => {
  const { page, key, button, prompts, seed } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
  for (const stage of ['before', 'after']) {
    await page.evaluate(stage => { window.signing.walletCheck = stage; }, stage);
    await button('Review claim').click();
    await button('Authorize with wallet').click();
    const message = stage === 'before' ? /verify the wallet before signing/ : /Check the status of any pending request before signing again/;
    await page.getByRole('alert').filter({ hasText: message }).waitFor();
    const reserved = await page.evaluate(key => Object.keys(localStorage).some(id => id.startsWith(key + '/claim/')), key);
    assert.equal(reserved, stage === 'after');
    assert.deepEqual(await prompts(), stage === 'before' ? [] : ['claim']);
    assert.equal(await page.evaluate(() => window.signing.submissions), 0);
    await page.reload();
    await button('Connect to Miden').click();
    await button('View deposit').click();
  }
  await page.getByText(/Checking the original claim/).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  assert.deepEqual(await prompts(), ['claim']);
});

test('Review new claim rechecks the original execution and deposit before releasing a saved claim', async t => {
  const { page, key, button, dialog, prompts, seed } = await savedArcFixture(t);
  const reservation = () => page.evaluate(key => Object.entries(localStorage)
    .find(([id]) => id.startsWith(key + '/claim/'))?.[1], key);
  await seed(JSON.stringify(delivered));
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
  await review.waitFor();
  await page.evaluate(() => { window.signing.previousClaim.status = 'pending'; });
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
  assert.equal(await reservation(), undefined);
  assert.deepEqual(await prompts(), ['claim']);
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  assert.notEqual(JSON.parse(await reservation()).proposalId, JSON.parse(original).proposalId);
  assert.deepEqual(await prompts(), ['claim', 'claim']);
  assert.equal(await page.evaluate(() => window.signing.submissions), 1);
});

test('a different claim reservation during Dynamic verification stops the spending signature', async t => {
  const { page, key, button, prompts, seed, challenge, sign } = await savedArcFixture(t, true);
  await seed(JSON.stringify(delivered));
  await page.evaluate(() => { window.signing.claimMfa = true; });
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await challenge.waitFor();
  const other = await page.evaluate(key => {
    const id = Object.keys(localStorage).find(id => id.startsWith(key + '/claim/'));
    const raw = JSON.stringify({ ...JSON.parse(localStorage.getItem(id)), proposalId: '0x' + '1'.repeat(64) });
    localStorage.setItem(id, raw);
    return { id, raw };
  }, key);
  await sign();
  await page.getByRole('alert').filter({ hasText: /saved attempt/ }).waitFor();
  assert.equal(await page.evaluate(id => localStorage.getItem(id), other.id), other.raw);
  assert.deepEqual(await prompts(), []);
});

test('a failed claim does not mask a new deposit error in the same dialog', async t => {
  const { page, button, dialog, prompts, seed, archive } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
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

test('an unsaved operation cannot strand a funded note before signing', async t => {
  const { page, key, button, prompts, seed } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
  await button('Review claim').click();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (id, value) {
      if (id.startsWith('gotty:operations/')) throw new DOMException('Full', 'QuotaExceededError');
      set.call(this, id, value);
    };
  });
  await button('Authorize with wallet').click();
  await page.getByText(/Unable to save the operation/).waitFor();
  assert.deepEqual(await prompts(), []);
  assert.equal(await page.evaluate(key => Object.keys(localStorage).some(id => id.startsWith(key + '/claim/')), key), false);
  await page.reload();
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await button('Review claim').waitFor();
});

test('an unavailable funding module leaves the dashboard and the original receipt usable', async t => {
  const { page, key, button, dialog, prompts } = await savedArcFixture(t);
  const record = JSON.stringify(delivered);
  const chunk = '**/fund-account-*.js';
  await page.route(chunk, route => route.fulfill({ contentType: 'text/javascript', body: 'throw new Error("Offline")' }));
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await dialog.getByText(/Could not load funding/).waitFor();
  await button('Close').click();
  await page.evaluate(({ key, record }) => localStorage.setItem(key, record), { key, record });
  await page.reload();
  await button('Connect to Miden').click();
  await page.getByText(/Could not load funding/).waitFor();
  await button('Refresh').click();
  await button('Claim').click();
  await button('Authorize with wallet').waitFor();
  await button('Cancel').click();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), record);
  assert.deepEqual(await prompts(), []);
  await page.unroute(chunk);
  await page.reload();
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await dialog.waitFor();
});

async function offlineClaim(t, query = '') {
  const { page, origin, button } = await dynamicFixture(t);
  const key = 'gotty:arc-testnet/v1/' + sender.toLowerCase() + '/' + recipient;
  const record = JSON.stringify(delivered);
  const requested = [];
  await page.route(/\/(?:fund-account|bridge)-[^/]+\.js$/, route => {
    requested.push(new URL(route.request().url()).pathname);
    return route.fulfill({ contentType: 'text/javascript', body: 'throw new Error("Offline")' });
  });
  await page.goto(origin + '?external&bridge' + query);
  await page.evaluate(({ key, record }) => localStorage.setItem(key, record), { key, record });
  await button('Connect to Miden').click();
  await page.getByText(/Could not load funding/).waitFor();
  await button('Claim').click();
  await button('Authorize with wallet').click();
  return { page, key, record, requested };
}

test('a same-value public payment can be claimed when the optional bridge is offline', async t => {
  const { page, key, record, requested } = await offlineClaim(t, '&payment');
  await page.getByRole('alert').filter({ hasText: /transaction was interrupted/ }).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]')), ['claim']);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), record);
  assert.ok(requested.some(path => path.includes('/bridge-')), 'The bridge chunk must be offline during authorization');
});

test('an offline bridge stops a matching mint before saving a review or prompting the wallet', async t => {
  const { page, key, record, requested } = await offlineClaim(t);
  await page.getByRole('alert').filter({ hasText: /Could not check the saved deposit/ }).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts ?? '[]')), []);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), record);
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some(id => id.startsWith('gotty:operations/'))), false);
  assert.ok(requested.some(path => path.includes('/bridge-')));
});

test('a dashboard claim made after archive is still reserved when the transfer resumes', async t => {
  const { page, button, dialog, prompts, claimFromDashboard, seed, archive, resume } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
  await button('Review claim').waitFor();
  await archive();
  await button('Close').click();
  await claimFromDashboard(/transaction was interrupted/);
  assert.deepEqual(await prompts(), ['claim']);

  await page.reload();
  await button('Connect to Miden').click();
  await button('Fund account').click();
  await resume();
  await dialog.getByText(/Checking the original claim/).or(button('Review claim')).waitFor();
  assert.equal(await button('Review claim').count(), 0);
  await dialog.getByText(/Checking the original claim/).waitFor();
  await page.evaluate(() => { window.signing.included = true; });
  await button('Check status').click();
  await dialog.getByText('Block 109').waitFor();
  assert.deepEqual(await prompts(), ['claim']);
});

test('a differently formatted Arc record can be archived, restored and updated without losing its deposit', async t => {
  const { page, key, button, dialog, seed, archive, resume, prompts } = await savedArcFixture(t);
  const record = JSON.stringify({ deposit: { afterBlock: '11' }, ...draft }, null, 2);
  await seed(record);
  const hash = dialog.getByLabel('Original Arc transaction hash');
  await hash.or(dialog.getByText(/cannot read this saved transfer/)).waitFor();
  assert.equal(await hash.isVisible(), true);
  await archive();
  await resume();
  await hash.waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), record);
  await page.evaluate(() => { sessionStorage.deposited = 'yes'; });
  await hash.fill(depositHash);
  await button('Recover from hash').click();
  await button('Review claim').waitFor();
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).deposit.hash, key), depositHash);
  assert.deepEqual(await prompts(), []);
});

test('a previously unreadable archive reopens only for the exact account and a supported record', async t => {
  const { page, key, button, dialog, prompts } = await savedArcFixture(t);
  const saved = JSON.stringify({ ...delivered, sender }, null, 2);
  await page.evaluate(({ key, saved, input }) => {
    const records = [saved, JSON.stringify({ ...JSON.parse(saved), recipient: '0x' + '99'.repeat(15) }),
      JSON.stringify({ ...JSON.parse(saved), nextAction: 'unknown' })];
    records.forEach((value, i) => {
      const time = Date.now() + i;
      localStorage.setItem(key + '/archive/' + time + '/' + i, JSON.stringify({ saved: value, time, unreadable: true }));
    });
    sessionStorage.deposited = 'yes';
    sessionStorage.depositData = input;
  }, { key, saved, input: arcFixture().state.input });
  await button('Connect to Miden').click();
  await button('Fund account').click();
  const resume = dialog.getByRole('button', { name: /Resume Arc Testnet USDC · 1 ·/ });
  await resume.click();
  await button('Review claim').waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), saved);
  assert.equal(await page.evaluate(key => Object.keys(localStorage).filter(k => k.startsWith(key + '/archive/')).length, key), 2);
  assert.deepEqual(await prompts(), []);
});

test('the dashboard honors a lost claim across archive, reload and a different active transfer', async t => {
  const { page, key, button, prompts, claimFromDashboard, seed, archive } = await savedArcFixture(t);
  await seed(JSON.stringify(delivered));
  await button('Review claim').click();
  await button('Authorize with wallet').click();
  await page.getByText(/Checking the original claim/).waitFor();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);

  await button('View deposit').click();
  await archive();
  await page.reload();
  await button('Connect to Miden').click();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);

  await button('Fund account').click();
  await page.getByLabel('Amount (USDC)').fill('2');
  await button('Review deposit').click();
  await button('Approve USDC').waitFor();
  await button('Close').click();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);

  await page.evaluate(key => localStorage.setItem(key, '{damaged'), key);
  await page.reload();
  await button('Connect to Miden').click();
  await claimFromDashboard(/already has a saved attempt/);
  assert.deepEqual(await prompts(), ['claim']);
});

test('unreadable transfers leave unrelated claims available and archive only the reviewed bytes', async t => {
  const { page, key, button, dialog, prompts, claimFromDashboard } = await savedArcFixture(t);
  const unknown = JSON.stringify({ route: 'unknown-v2', amount: '2000000' });
  const damaged = '{incomplete';
  await page.evaluate(({ key, unknown }) => {
    localStorage.setItem(key, unknown);
    localStorage.setItem(key + '/delivery', 'original delivery');
  }, { key, unknown });
  await button('Connect to Miden').click();
  await button('View deposit').click();
  await dialog.getByText(/cannot read this saved transfer/i).waitFor();
  await button('Close').click();
  await claimFromDashboard(/transaction was interrupted/);
  assert.deepEqual(await prompts(), ['claim']);

  await button('View deposit').click();
  await button('Archive transfer').click();
  await page.evaluate(({ key, damaged }) => localStorage.setItem(key, damaged), { key, damaged });
  await button('Confirm archive').click();
  await dialog.getByText(/deposit changed/i).waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), damaged);
  await button('Archive transfer').click();
  await button('Confirm archive').click();
  await button('Review deposit').waitFor();
  const saved = await page.evaluate(key => Object.keys(localStorage)
    .filter(id => id.startsWith(key + '/archive/')).map(id => JSON.parse(localStorage.getItem(id))), key);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].saved, damaged);
  assert.equal(saved[0].delivery, 'original delivery');
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
});
