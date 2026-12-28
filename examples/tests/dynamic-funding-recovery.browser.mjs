import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arcFixture, depositHash, sender } from '../../bridge/tests/arc-fixture.ts';
import { dynamicContext, dynamicFixture } from './dynamic/fixture.mjs';
import { arcKey, delivered, draft, holdAction, savedArcFixture } from './dynamic/funding-fixture.mjs';

const conflict = /A funding request is open in another tab/;
const fundingChunks = /\/(?:fund-account|bridge)-[^/]+\.js$/;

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

test('another tab can start and finish tracking while the dashboard is idle', async t => {
  const open = await fundingTabs(t);
  const { page, click } = await open('?external&bridge');
  const other = await open('?external&bridge');
  const loaded = [];
  page.on('request', request => { if (fundingChunks.test(request.url())) loaded.push(request.url()); });
  const otherKey = arcKey.replace(sender.toLowerCase(), '0x' + '99'.repeat(20));
  await other.page.evaluate(key => localStorage.setItem(key, 'another wallet'), otherKey);
  await click('Connect to Miden');
  await page.getByRole('button', { name: 'Fund account' }).waitFor();
  const view = page.getByRole('button', { name: 'View deposit' });
  assert.equal(await view.count(), 0);
  assert.deepEqual(loaded, []);

  await other.page.evaluate(({ key, draft }) => localStorage.setItem(key, JSON.stringify(draft)), { key: arcKey, draft });
  await view.waitFor();
  await page.getByText(/Arc Testnet deposit/).waitFor();
  assert.ok(loaded.some(url => url.includes('/fund-account-')));
  await other.page.evaluate(key => localStorage.removeItem(key), arcKey);
  await view.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => sessionStorage.getItem('prompts')), null);
});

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

test('a different claim in another tab cannot dismiss wallet access for the current approval', async t => {
  const open = await fundingTabs(t);
  const { page, click } = await open('?external&bridge');
  const other = await open('?external&bridge');
  await click('Connect to Miden');
  await click('Fund account');
  await page.getByLabel('Amount (USDC)').fill('1');
  await click('Review deposit');
  await page.evaluate(() => { window.signing.unauthorized = true; });
  await click('Approve USDC');
  await page.getByText(/did not authorize this account/).waitFor();
  const claim = arcKey + '/claim/0x' + '99'.repeat(32);
  await page.evaluate(key => {
    window.addEventListener('storage', event => { if (event.key === key) window.signing.sawClaim = true; });
  }, claim);
  await other.page.evaluate(key => localStorage.setItem(key, 'unrelated attempt'), claim);
  await page.waitForFunction(() => window.signing.sawClaim);
  await click('Review wallet access');
  await page.waitForFunction(() => JSON.parse(sessionStorage.prompts).includes('access'));
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.prompts)), ['approve', 'access']);
});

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

test('an unavailable funding module leaves the dashboard and the original receipt usable', async t => {
  const { page, key, button, dialog, prompts } = await savedArcFixture(t);
  const record = JSON.stringify(delivered);
  const chunk = '**/fund-account-*.js';
  // A failed download can be retried on reload. A throwing script can stay cached.
  await page.route(chunk, route => route.abort('aborted'));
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
  const key = arcKey;
  const record = JSON.stringify(delivered);
  const requested = [];
  await page.route(fundingChunks, route => {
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

async function resumeDashboardClaim(t, options) {
  const fixture = await savedArcFixture(t, options);
  const { page, button, dialog, prompts, claimFromDashboard, seed, archive, resume } = fixture;
  await seed();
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
  return fixture;
}

test('a dashboard claim made after archive is still reserved when the transfer resumes', async t => {
  const { button, dialog, prompts } = await resumeDashboardClaim(t);
  const check = button('Check status');
  // Keep the automatic poll from resolving the claim before the manual check.
  await check.evaluate(node => node.addEventListener('click', () => {
    window.signing.included = true;
  }, { once: true }));
  await check.click();
  await dialog.getByText('Block 109').waitFor();
  assert.deepEqual(await prompts(), ['claim']);
});

test('a touch press on Check status cannot dismiss a newly confirmed claim', async t => {
  const { page, key, button, dialog, prompts } = await resumeDashboardClaim(t, {
    mockClock: true, phone: { width: 390, height: 800 },
  });
  const saved = () => page.evaluate(key => localStorage.getItem(key), key);
  const original = await saved();
  assert.ok(original);
  const release = await holdAction(page, button('Check status'), 'touch');
  await page.evaluate(() => { window.signing.included = true; });
  await page.clock.fastForward(6_100);
  const receipt = dialog.getByText('Block 109');
  await receipt.waitFor();
  await release();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await receipt.isVisible(), true);
  assert.equal(await saved(), original);
  await button('Done').tap();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await saved(), null);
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
  await seed();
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
